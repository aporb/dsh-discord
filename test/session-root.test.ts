/**
 * Session working-root resolution (ISSUE-2). The delivery module needs the
 * session's working directory to enforce path containment before a single
 * byte is read. The root comes from the session observation — the
 * `workingDirectory` projection, falling back to the private `header.cwd` —
 * and every path that returns must satisfy the same contract:
 *
 * - a resolved root is absolute and never empty;
 * - absent / non-absolute / unobservable roots are values, never throws;
 * - the observation is disposed on every path (including a timeout whose
 *   observation lands late) — an undiposed observe leaks the host's watch.
 */

import { describe, expect, it, vi } from 'vitest'

import {
  resolveSessionWorkingRoot,
  type SessionObservationFace,
} from '../src/dsh/session-root.js'

type Observation = Awaited<ReturnType<SessionObservationFace['observeSession']>>

/** An observation whose disposal is observable and whose dispose() rejects. */
function trackedObservation(input: {
  header?: { cwd?: string }
  values?: Record<string, unknown>
}): { observation: Observation; disposed: () => number } {
  let disposalCount = 0
  const observation = {
    ...(input.header === undefined ? {} : { header: input.header }),
    projections: { values: input.values ?? {} },
    [Symbol.asyncDispose]: () => {
      disposalCount += 1
      return Promise.resolve()
    },
  } as unknown as Observation
  return { observation, disposed: () => disposalCount }
}

function faceReturning(observation: Observation | Promise<Observation>): SessionObservationFace {
  return { observeSession: () => Promise.resolve(observation) }
}

describe('session working root', () => {
  it('prefers the workingDirectory projection and falls back to header.cwd', async () => {
    const fromProjection = trackedObservation({
      header: { cwd: '/tmp/project-fallback' },
      values: { workingDirectory: '/Users/dev/project' },
    })
    expect(await resolveSessionWorkingRoot(faceReturning(fromProjection.observation), 'sess-1'))
      .toEqual({ outcome: 'resolved', root: '/Users/dev/project' })
    expect(fromProjection.disposed()).toBe(1)

    const fromHeader = trackedObservation({ header: { cwd: '/tmp/project-fallback' } })
    expect(await resolveSessionWorkingRoot(faceReturning(fromHeader.observation), 'sess-1'))
      .toEqual({ outcome: 'resolved', root: '/tmp/project-fallback' })
    expect(fromHeader.disposed()).toBe(1)

    // An empty projection must not shadow a usable header.cwd.
    const emptyProjection = trackedObservation({
      header: { cwd: '/tmp/from-header' },
      values: { workingDirectory: '' },
    })
    expect(await resolveSessionWorkingRoot(faceReturning(emptyProjection.observation), 'sess-1'))
      .toEqual({ outcome: 'resolved', root: '/tmp/from-header' })
    expect(emptyProjection.disposed()).toBe(1)
  })

  it('refuses an absent or non-absolute root and disposes the observation', async () => {
    const absent = trackedObservation({})
    expect(await resolveSessionWorkingRoot(faceReturning(absent.observation), 'sess-1'))
      .toEqual({ outcome: 'unavailable', reason: 'absent' })
    expect(absent.disposed()).toBe(1)

    const relative = trackedObservation({ values: { workingDirectory: 'relative/project' } })
    expect(await resolveSessionWorkingRoot(faceReturning(relative.observation), 'sess-1'))
      .toEqual({ outcome: 'unavailable', reason: 'not-absolute' })
    expect(relative.disposed()).toBe(1)

    const nonString = trackedObservation({ values: { workingDirectory: 42 } })
    expect(await resolveSessionWorkingRoot(faceReturning(nonString.observation), 'sess-1'))
      .toEqual({ outcome: 'unavailable', reason: 'absent' })
    expect(nonString.disposed()).toBe(1)
  })

  it('never throws when observeSession fails; reports unavailable', async () => {
    const failure: SessionObservationFace = {
      observeSession: () => Promise.reject(new Error('rpc down')),
    }
    await expect(resolveSessionWorkingRoot(failure, 'sess-1'))
      .resolves.toEqual({ outcome: 'unavailable', reason: 'observe-failed' })

    // A synchronous throw from the host face must not escape either.
    const throwing: SessionObservationFace = {
      observeSession: () => { throw new Error('service missing') },
    }
    await expect(resolveSessionWorkingRoot(throwing, 'sess-1'))
      .resolves.toEqual({ outcome: 'unavailable', reason: 'observe-failed' })
  })

  it('times out and still disposes a late observation', async () => {
    vi.useFakeTimers()
    try {
      let resolveObservation!: (observation: Observation) => void
      const pending = new Promise<Observation>((resolve) => { resolveObservation = resolve })
      const late = trackedObservation({ header: { cwd: '/tmp/late' } })
      const face: SessionObservationFace = { observeSession: () => pending }

      const result = resolveSessionWorkingRoot(face, 'sess-1', { timeoutMs: 10 })
      await vi.advanceTimersByTimeAsync(10)
      expect(await result).toEqual({ outcome: 'unavailable', reason: 'timeout' })
      expect(late.disposed()).toBe(0)

      // The observation lands after the deadline: the module must dispose it
      // (a late host watch would otherwise leak with no owner) and never
      // resolve the already-settled result.
      resolveObservation(late.observation)
      await Promise.resolve()
      await Promise.resolve()
      expect(late.disposed()).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('disposes a late observation that rejects after the timeout without an unhandled rejection', async () => {
    vi.useFakeTimers()
    const logged: string[] = []
    try {
      let rejectObservation!: (cause: unknown) => void
      const pending = new Promise<Observation>((_resolve, reject) => { rejectObservation = reject })
      const face: SessionObservationFace = { observeSession: () => pending }

      const result = resolveSessionWorkingRoot(face, 'sess-1', {
        timeoutMs: 5,
        log: event => { logged.push(event) },
      })
      await vi.advanceTimersByTimeAsync(5)
      expect(await result).toEqual({ outcome: 'unavailable', reason: 'timeout' })

      rejectObservation(new Error('late rpc failure'))
      await Promise.resolve()
      await Promise.resolve()
      expect(logged).not.toContain('discord_session_root_threw')
    } finally {
      vi.useRealTimers()
    }
  })

  it('logs an error code, never a path, when observation or disposal fails', async () => {
    // HY-3: assert the detail payload itself. Node fs/RPC error messages embed
    // absolute paths; the diagnostics carry a stable code instead and never
    // the message, or a local plugin log would leak the session root.
    const secrets = '/abs/secret/session-root'
    const logs: Array<{ event: string; detail: unknown }> = []
    const log = (event: string, detail?: unknown): void => { logs.push({ event, detail }) }

    // A real fs/RPC code is preserved; the path-bearing message is not.
    const enoent = Object.assign(new Error(`ENOENT: no such file or directory, open '${secrets}'`), { code: 'ENOENT' })
    await expect(resolveSessionWorkingRoot({
      observeSession: () => Promise.reject(enoent),
    }, 'sess-1', { log })).resolves.toEqual({ outcome: 'unavailable', reason: 'observe-failed' })

    // A code-less Error degrades to the generic 'error'.
    await expect(resolveSessionWorkingRoot({
      observeSession: () => Promise.reject(new Error(`failed at ${secrets}`)),
    }, 'sess-1', { log })).resolves.toEqual({ outcome: 'unavailable', reason: 'observe-failed' })

    // Disposal rejection follows the same code-only rule.
    const disposalFailure = Object.assign(new Error(`EBADF: bad file descriptor, close '${secrets}'`), { code: 'EBADF' })
    const observation = {
      projections: { values: { workingDirectory: '/tmp/project' } },
      [Symbol.asyncDispose]: () => Promise.reject(disposalFailure),
    } as unknown as Observation
    await expect(resolveSessionWorkingRoot(faceReturning(observation), 'sess-1', { log }))
      .resolves.toEqual({ outcome: 'resolved', root: '/tmp/project' })
    await vi.waitFor(() => {
      expect(logs.map(item => item.event)).toContain('discord_session_root_dispose_threw')
    })

    const observeFailures = logs.filter(item => item.event === 'discord_session_root_observe_failed')
    expect(observeFailures).toHaveLength(2)
    expect(observeFailures[0]?.detail).toEqual({ code: 'ENOENT' })
    expect(observeFailures[1]?.detail).toEqual({ code: 'error' })
    expect(logs.find(item => item.event === 'discord_session_root_dispose_threw')?.detail)
      .toEqual({ code: 'EBADF' })
    for (const { detail } of logs) {
      expect(JSON.stringify(detail)).not.toContain(secrets)
      expect(JSON.stringify(detail)).not.toContain('/')
    }
  })
})
