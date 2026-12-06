/**
 * Session working-root resolution for present()-file delivery (ISSUE-2).
 *
 * The delivery module enforces path containment under the session's working
 * directory before it reads one byte, so it needs a trustworthy root. The
 * host exposes it through `sessionQuery.observeSession`: the
 * `workingDirectory` projection (the live value the host keeps for the
 * session) with the private `header.cwd` as fallback.
 *
 * Failure is a value, never a throw: a session whose root cannot be observed
 * (absent, non-absolute, RPC failure, timeout) resolves `unavailable` and the
 * delivery module refuses the event with one actionable line. Every path
 * disposes the observation — an undisposed observe leaks a host watch, and a
 * late observation that lands after the timeout is disposed by a
 * continuation that also swallows its rejection (no unhandled rejection can
 * reach the host process).
 */

import { isAbsolute } from 'node:path'

import { errorCode } from './error-code.js'

export type SessionRootResult =
  | { outcome: 'resolved'; root: string }
  | { outcome: 'unavailable'; reason: 'absent' | 'not-absolute' | 'observe-failed' | 'timeout' }

/** Narrow slice of the host `sessionQuery` service the resolver consumes. */
export interface SessionObservationFace {
  observeSession(sessionId: string): Promise<{
    header?: { cwd?: string }
    projections?: { values?: Record<string, unknown> }
  } & Partial<AsyncDisposable>>
}

export interface SessionRootOptions {
  /** Diagnostic sink; receives failure-shaped events only. */
  log?: (event: string, detail?: unknown) => void
  /** Upper bound on the observe RPC (default 10s — a local unary read). */
  timeoutMs?: number
}

const DEFAULT_TIMEOUT_MS = 10_000

class ObserveTimeoutError extends Error {}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new ObserveTimeoutError(`observeSession exceeded ${String(timeoutMs)}ms`))
    }, timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (cause: unknown) => {
        clearTimeout(timer)
        reject(cause instanceof Error ? cause : new Error(String(cause)))
      },
    )
  })
}

/** The host-face disposal convention: asyncDispose first, then dispose(). */
function disposeObservation(
  observation: Awaited<ReturnType<SessionObservationFace['observeSession']>>,
  log: SessionRootOptions['log'],
): void {
  const dispose = (observation as { [Symbol.asyncDispose]?: () => unknown } | undefined)?.[Symbol.asyncDispose]
    ?? (observation as { dispose?: () => unknown } | undefined)?.dispose
  if (typeof dispose !== 'function') return
  try {
    Promise.resolve(dispose.call(observation)).catch((cause: unknown) => {
      log?.('discord_session_root_dispose_threw', { code: errorCode(cause) })
    })
  } catch (cause) {
    log?.('discord_session_root_dispose_threw', { code: errorCode(cause) })
  }
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * Resolve the session's absolute working root. One observation per call (the
 * caller invokes this per delivered event; nothing is cached acress events).
 */
export async function resolveSessionWorkingRoot(
  face: SessionObservationFace,
  sessionId: string,
  options: SessionRootOptions = {},
): Promise<SessionRootResult> {
  const log = options.log
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  let pending: Promise<Awaited<ReturnType<SessionObservationFace['observeSession']>>>
  try {
    pending = face.observeSession(sessionId)
  } catch (cause) {
    log?.('discord_session_root_observe_failed', { code: errorCode(cause) })
    return { outcome: 'unavailable', reason: 'observe-failed' }
  }
  let observation: Awaited<ReturnType<SessionObservationFace['observeSession']>>
  try {
    observation = await withTimeout(pending, timeoutMs)
  } catch (cause) {
    if (cause instanceof ObserveTimeoutError) {
      // The observation may still land; its disposal is the late continuation
      // that also swallows whatever else the promise does later.
      void pending.then(
        late => { disposeObservation(late, log) },
        () => { /* already reported as timeout; a late failure adds nothing */ },
      )
      return { outcome: 'unavailable', reason: 'timeout' }
    }
    log?.('discord_session_root_observe_failed', { code: errorCode(cause) })
    return { outcome: 'unavailable', reason: 'observe-failed' }
  }
  try {
    const values = observation.projections?.values
    const fromProjection = readString(values?.['workingDirectory'])
    const fromHeader = readString(observation.header?.cwd)
    const root = fromProjection ?? fromHeader
    if (root === undefined) return { outcome: 'unavailable', reason: 'absent' }
    // Fail closed: a relative root would silently resolve against the host
    // process's cwd and could contain anything.
    if (!isAbsolute(root)) return { outcome: 'unavailable', reason: 'not-absolute' }
    return { outcome: 'resolved', root }
  } finally {
    disposeObservation(observation, log)
  }
}
