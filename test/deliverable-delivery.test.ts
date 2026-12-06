/**
 * Deliverable delivery (ISSUE-2): one live `deliverables/presented` event is
 * planned, validated and uploaded as at most a few silent attachment messages
 * in the bound thread. The contract this file pins:
 *
 * - at-most-once: snapshot carriers are ignored, a repeated live
 *   `(threadId, seq)` uploads once, and an `unknown` upload is never resent;
 * - fail-closed reads: a per-file `O_NOFOLLOW` open, `fstat` and the byte
 *   read share one fd; realpath containment under the session root; the
 *   per-file and per-event caps are enforced before upload;
 * - one actionable line on refusal, sibling files still delivered;
 * - chunking at <= 4 attachments per message (5-8 files -> two messages);
 * - flag off = byte-identical behavior (zero reads, uploads, messages).
 */

import { chmod, mkdir, mkdtemp, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'

import {
  createDeliverableDelivery,
  DEDUPE_CAPACITY,
  MAX_ATTACHMENTS_PER_MESSAGE,
  MAX_EVENT_TOTAL_BYTES,
  MAX_FILE_BYTES,
  MAX_FILES_PER_EVENT,
  type DeliverableDeliveryDeps,
} from '../src/features/deliverable-delivery.js'
import type { MultipartBody, SharedRestClient } from '../src/discord/rest.js'
import type { SessionRootResult } from '../src/dsh/session-root.js'
import { errorCode } from '../src/dsh/error-code.js'
import { createCopy, type CopyTable } from '../src/i18n.js'

type UploadOutcome = 'completed' | 'unknown' | 'rejected'

interface UploadCall {
  path: string
  body: MultipartBody
}

interface LineCall {
  path: string
  body: Record<string, unknown>
}

/** Deterministic copy overrides so assertions do not ride prose. */
function testCopy(): CopyTable {
  return {
    ...createCopy(),
    fileDeliveryCaption: (count: number) => `CAPTION:${String(count)}`,
    fileDeliveryRefused: (names: string, count: number) => `REFUSED:${String(count)}:${names}`,
    fileDeliveryRootUnavailable: 'ROOT-UNAVAILABLE',
    fileDeliveryUnconfirmed: 'UNCONFIRMED',
    fileDeliveryRejected: 'REJECTED',
  }
}

function createFakeRest(outcomes: UploadOutcome[] = []) {
  const uploads: UploadCall[] = []
  const lines: LineCall[] = []
  const client = {
    request: (_method: string, requestPath: string, body?: unknown) => {
      lines.push({ path: requestPath, body: (body ?? {}) as Record<string, unknown> })
      return Promise.resolve({ outcome: 'completed', status: 200, body: { id: `line-${String(lines.length)}` } })
    },
    requestMultipart: (requestPath: string, body: MultipartBody) => {
      uploads.push({ path: requestPath, body })
      const queued = outcomes.shift() ?? 'completed'
      if (queued === 'unknown') return Promise.resolve({ outcome: 'unknown', reason: 'network-unreachable' })
      if (queued === 'rejected') {
        return Promise.resolve({ outcome: 'rejected', status: 413, error: { code: 40005, message: 'too big' } })
      }
      return Promise.resolve({ outcome: 'completed', status: 200, body: { id: `msg-${String(uploads.length)}` } })
    },
  } as unknown as SharedRestClient
  return { client, uploads, lines }
}

interface Harness {
  deliver: ReturnType<typeof createDeliverableDelivery>['deliver']
  uploads: UploadCall[]
  lines: LineCall[]
  logs: string[]
  logDetails: Array<{ event: string; detail: unknown }>
  rootCalls: string[]
}

function createHarness(root: string, options: {
  enabled?: boolean
  outcomes?: UploadOutcome[]
  rootResult?: SessionRootResult
  rest?: SharedRestClient
  throwRoot?: boolean
} = {}): Harness {
  const fake = createFakeRest(options.outcomes)
  const logs: string[] = []
  const logDetails: Array<{ event: string; detail: unknown }> = []
  const rootCalls: string[] = []
  const deps: DeliverableDeliveryDeps = {
    setting: () => ({ enabled: options.enabled ?? true }),
    resolveRoot: (sessionId) => {
      rootCalls.push(sessionId)
      if (options.throwRoot === true) return Promise.reject(new Error('observe blew up'))
      return Promise.resolve(options.rootResult ?? { outcome: 'resolved', root })
    },
    rest: () => Promise.resolve(options.rest ?? fake.client),
    copy: () => testCopy(),
    log: (event, detail) => {
      logs.push(event)
      logDetails.push({ event, detail })
    },
  }
  return {
    deliver: createDeliverableDelivery(deps).deliver,
    uploads: fake.uploads,
    lines: fake.lines,
    logs,
    logDetails,
    rootCalls,
  }
}

/** One live present() event as the host event bridge forwards it. */
function presented(
  files: Array<{ path: string; description?: string }>,
  options: { carrier?: 'snapshot' | 'live'; seq?: number; threadId?: string } = {},
) {
  return {
    sessionId: 'sess-1',
    threadId: options.threadId ?? 'thread-1',
    carrier: options.carrier ?? ('live' as const),
    ...(options.seq === undefined ? { seq: 1 } : { seq: options.seq }),
    data: { turn: 1, callId: 'call-1', files },
  }
}

const settle = (): Promise<void> => new Promise(resolve => { setTimeout(resolve, 25) })

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 5_000): Promise<void> {
  const startedAt = Date.now()
  while (!predicate()) {
    if (Date.now() - startedAt > timeoutMs) throw new Error(`timed out waiting for ${label}`)
    await new Promise(resolve => { setTimeout(resolve, 5) })
  }
}

const roots: string[] = []

async function makeRoot(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'dsh-deliverable-'))
  roots.push(root)
  return root
}

async function makeFile(root: string, relative: string, content: string | Uint8Array): Promise<string> {
  const target = path.join(root, relative)
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, content)
  return target
}

/** A sparse file of `size` bytes (cheap for the multi-MiB cap fixtures). */
async function makeSparseFile(root: string, relative: string, size: number): Promise<string> {
  const target = path.join(root, relative)
  await mkdir(path.dirname(target), { recursive: true })
  await writeFile(target, Buffer.alloc(0))
  await truncate(target, size)
  return target
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await rm(root, { recursive: true, force: true })
  }
})

describe('deliverable delivery', () => {
  it('plans one message per four attachments and keeps the per-file and per-event caps', async () => {
    const root = await makeRoot()
    for (const name of ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt', 'f.txt']) {
      await makeFile(root, name, `content-${name}`)
    }
    const harness = createHarness(root)
    harness.deliver(presented([
      { path: 'a.txt', description: 'first' },
      { path: 'b.txt' },
      { path: 'c.txt' },
      { path: 'd.txt' },
      { path: 'e.txt' },
      { path: 'f.txt' },
    ]))
    await waitFor(() => harness.uploads.length === 2, 'two chunk uploads')

    expect(harness.uploads).toHaveLength(2)
    const firstPayload = harness.uploads[0]?.body.payloadJson as { content: string; attachments: Array<{ id: number; description?: string }>; flags: number; allowed_mentions: unknown }
    const secondPayload = harness.uploads[1]?.body.payloadJson as typeof firstPayload
    // Chunking: <= 4 attachments per message, declared order preserved.
    expect(firstPayload.attachments).toHaveLength(MAX_ATTACHMENTS_PER_MESSAGE)
    expect(secondPayload.attachments).toHaveLength(2)
    expect(firstPayload.content).toBe('CAPTION:4')
    expect(secondPayload.content).toBe('CAPTION:2')
    expect(harness.uploads[0]?.body.files.map(file => file.filename))
      .toEqual(['a.txt', 'b.txt', 'c.txt', 'd.txt'])
    expect(harness.uploads[1]?.body.files.map(file => file.filename)).toEqual(['e.txt', 'f.txt'])
    expect(harness.uploads[0]?.body.files[0]?.contentType).toBe('text/plain')
    expect(firstPayload.attachments[0]?.description).toBe('first')
    expect(firstPayload.flags).toBe(1 << 12)
    expect(firstPayload.allowed_mentions).toEqual({ parse: [] })
    // Every declared file was found — no refusal line at all.
    expect(harness.lines).toHaveLength(0)

    // Per-file cap: an 11 MiB sparse file is refused (too-large) while a
    // valid sibling in the same event still delivers.
    await makeSparseFile(root, 'big.bin', MAX_FILE_BYTES + 1)
    await makeFile(root, 'small.txt', 'ok')
    const capHarness = createHarness(root)
    capHarness.deliver(presented([{ path: 'big.bin' }, { path: 'small.txt' }], { seq: 2 }))
    await waitFor(() => capHarness.uploads.length === 1 && capHarness.lines.length === 1, 'cap refusal + sibling upload')
    expect(capHarness.uploads[0]?.body.files.map(file => file.filename)).toEqual(['small.txt'])
    expect(capHarness.lines[0]?.body['content']).toContain('REFUSED:1:big.bin')

    // Per-event total cap: three 7 MiB files exceed 20 MiB, so the third is
    // refused (over-total) and the first two ride one message.
    for (const name of ['t1.bin', 't2.bin', 't3.bin']) {
      await makeSparseFile(root, name, 7 * 1024 * 1024)
    }
    const totalHarness = createHarness(root)
    totalHarness.deliver(presented([{ path: 't1.bin' }, { path: 't2.bin' }, { path: 't3.bin' }], { seq: 3 }))
    await waitFor(() => totalHarness.uploads.length === 1 && totalHarness.lines.length === 1, 'total-cap refusal')
    expect(totalHarness.uploads[0]?.body.files.map(file => file.filename)).toEqual(['t1.bin', 't2.bin'])
    expect(totalHarness.uploads[0]?.body.files.reduce((sum, file) => sum + file.data.byteLength, 0))
      .toBeLessThanOrEqual(MAX_EVENT_TOTAL_BYTES)
    expect(totalHarness.lines[0]?.body['content']).toContain('REFUSED:1:t3.bin')
    expect(harness.logs).toContain('discord_deliverable_sent')
  })

  it('refuses a symlink final component (O_NOFOLLOW) without reading its target', async () => {
    const root = await makeRoot()
    await makeFile(root, 'target.txt', 'TOP-SECRET-TARGET-CONTENT')
    await symlink('target.txt', path.join(root, 'link.txt'))
    const harness = createHarness(root)
    harness.deliver(presented([{ path: 'link.txt' }]))
    await waitFor(() => harness.lines.length === 1, 'symlink refusal line')
    await settle()
    expect(harness.uploads).toHaveLength(0)
    expect(harness.lines[0]?.body['content']).toContain('REFUSED:1:link.txt')
    // The target was never read and never uploaded.
    expect(harness.logs).toContain('discord_deliverable_refused')
    expect(JSON.stringify(harness.uploads)).not.toContain('TOP-SECRET-TARGET-CONTENT')
  })

  it('refuses a file whose real parent escapes the workspace root', async () => {
    const root = await makeRoot()
    const outside = await mkdtemp(path.join(tmpdir(), 'dsh-deliverable-outside-'))
    roots.push(outside)
    await writeFile(path.join(outside, 'secret.txt'), 'OUTSIDE-SECRET')
    // Two escape shapes: a symlinked directory inside the root and a raw
    // `..` traversal in the declared path — both must be judged by realpath.
    await symlink(outside, path.join(root, 'escape'), 'dir')
    const traversal = path.join(root, '..', path.basename(outside), 'secret.txt')
    const harness = createHarness(root)
    harness.deliver(presented([{ path: 'escape/secret.txt' }, { path: traversal }]))
    await waitFor(() => harness.lines.length === 1, 'containment refusal line')
    await settle()
    expect(harness.uploads).toHaveLength(0)
    expect(harness.lines[0]?.body['content']).toContain('REFUSED:2')
    expect(JSON.stringify(harness.lines)).not.toContain('OUTSIDE-SECRET')
    expect(JSON.stringify(harness.lines)).not.toContain(root)
  })

  it('refuses missing, unreadable and directory paths while delivering the valid files of the same event', async () => {
    const root = await makeRoot()
    await makeFile(root, 'ok.txt', 'valid')
    await mkdir(path.join(root, 'dir1'), { recursive: true })
    const unreadable = await makeFile(root, 'blocked.txt', 'nope')
    await chmod(unreadable, 0o000)
    const enforceUnreadable = typeof process.getuid === 'function' && process.getuid() !== 0
    const harness = createHarness(root)
    harness.deliver(presented([
      { path: 'missing.txt' },
      { path: 'dir1' },
      { path: 'blocked.txt' },
      { path: 'ok.txt' },
    ]))
    const expectedRefusals = enforceUnreadable ? 3 : 2
    await waitFor(
      () => harness.uploads.length === 1 && harness.lines.length === 1,
      'refusal summary + valid sibling',
    )
    expect(harness.uploads[0]?.body.files.map(file => file.filename)).toEqual(['ok.txt'])
    expect(harness.lines[0]?.body['content']).toContain(`REFUSED:${String(expectedRefusals)}`)
    expect(harness.lines[0]?.body['content']).toContain('missing.txt')
    expect(harness.lines[0]?.body['content']).toContain('dir1')
    // Exactly one refusal summary line per event — not one per bad path.
    expect(harness.lines).toHaveLength(1)
  })

  it('reads the bytes through the validation fd (size and content from the same handle)', async () => {
    // The read shares the O_NOFOLLOW handle that fstat() validated, so the
    // payload must be the exact on-disk bytes (a second path-based open is
    // what the fd design removes); the fstat size feeds the caps above.
    const root = await makeRoot()
    const payload = Buffer.from('binary\u0000payload\r\nwith trailing bytes')
    await makeFile(root, 'exact.txt', payload)
    const harness = createHarness(root)
    harness.deliver(presented([{ path: 'exact.txt' }]))
    await waitFor(() => harness.uploads.length === 1, 'exact-byte upload')
    expect(harness.uploads[0]?.body.files[0]?.data).toEqual(new Uint8Array(payload))
    expect(harness.uploads[0]?.body.files[0]?.filename).toBe('exact.txt')
  })

  it('ignores a snapshot-carried event: zero uploads', async () => {
    const root = await makeRoot()
    await makeFile(root, 'report.txt', 'history')
    const harness = createHarness(root)
    const event = presented([{ path: 'report.txt' }], { carrier: 'snapshot', seq: 9 })
    harness.deliver(event)
    harness.deliver(event)
    await settle()
    // The opening snapshot replays journal history: a crash-before-turn-end
    // replay must never re-upload (RT-14).
    expect(harness.uploads).toHaveLength(0)
    expect(harness.lines).toHaveLength(0)
    expect(harness.rootCalls).toHaveLength(0)
    expect(harness.logs).toEqual([])
  })

  it('deduplicates a repeated live (threadId, seq) and keeps the dedupe set bounded', async () => {
    const root = await makeRoot()
    await makeFile(root, 'one.txt', 'one')
    const harness = createHarness(root)
    harness.deliver(presented([{ path: 'one.txt' }], { seq: 1 }))
    await waitFor(() => harness.uploads.length === 1, 'first live delivery')
    // A replayed live record with the same seq is a duplicate: one upload.
    harness.deliver(presented([{ path: 'one.txt' }], { seq: 1 }))
    await settle()
    expect(harness.uploads).toHaveLength(1)

    // Fill the bounded set past capacity: seq 1 must be evicted (FIFO), a
    // recent seq stays deduplicated.
    for (let seq = 2; seq <= DEDUPE_CAPACITY + 1; seq += 1) {
      harness.deliver(presented([{ path: 'one.txt' }], { seq }))
    }
    // 1 initial + DEDUPE_CAPACITY distinct live events; the set is capped.
    await waitFor(
      () => harness.uploads.length === DEDUPE_CAPACITY + 1,
      'bounded dedupe fill',
    )
    const beforeRecent = harness.uploads.length
    harness.deliver(presented([{ path: 'one.txt' }], { seq: DEDUPE_CAPACITY + 1 }))
    await settle()
    expect(harness.uploads).toHaveLength(beforeRecent)
    // The oldest key was evicted, so it is processed again — the set never
    // grows without bound.
    harness.deliver(presented([{ path: 'one.txt' }], { seq: 1 }))
    await waitFor(() => harness.uploads.length === beforeRecent + 1, 'evicted seq reprocessed')
  })

  it('never resends an upload whose outcome is unknown and posts one actionable line', async () => {
    const root = await makeRoot()
    for (const name of ['u1.txt', 'u2.txt', 'u3.txt', 'u4.txt', 'u5.txt']) {
      await makeFile(root, name, name)
    }
    const harness = createHarness(root, { outcomes: ['unknown'] })
    harness.deliver(presented([
      { path: 'u1.txt' }, { path: 'u2.txt' }, { path: 'u3.txt' }, { path: 'u4.txt' }, { path: 'u5.txt' },
    ]))
    await waitFor(() => harness.uploads.length === 1 && harness.lines.length === 1, 'unknown upload outcome')
    await settle()
    // At most one HTTP attempt: no blind resend, and the remaining chunk
    // never starts after an unobservable outcome.
    expect(harness.uploads).toHaveLength(1)
    expect(harness.lines).toHaveLength(1)
    expect(harness.lines[0]?.body['content']).toBe('UNCONFIRMED')
    expect(harness.logs).toContain('discord_deliverable_unknown')
  })

  it('stops after a rejected upload and posts one actionable line', async () => {
    const root = await makeRoot()
    for (const name of ['r1.txt', 'r2.txt', 'r3.txt', 'r4.txt', 'r5.txt']) {
      await makeFile(root, name, name)
    }
    const harness = createHarness(root, { outcomes: ['rejected'] })
    harness.deliver(presented([
      { path: 'r1.txt' }, { path: 'r2.txt' }, { path: 'r3.txt' }, { path: 'r4.txt' }, { path: 'r5.txt' },
    ]))
    await waitFor(() => harness.uploads.length === 1 && harness.lines.length === 1, 'rejected upload outcome')
    await settle()
    expect(harness.uploads).toHaveLength(1)
    expect(harness.lines[0]?.body['content']).toBe('REJECTED')
    expect(harness.logs).toContain('discord_deliverable_rejected')
  })

  it('sanitizes filenames and descriptions and never leaks absolute paths into message content', async () => {
    const root = await makeRoot()
    const longName = `<@123456789012345678> @everyone ${'x'.repeat(150)}.txt`
    await makeFile(root, longName, 'payload')
    const harness = createHarness(root)
    harness.deliver(presented([{
      path: longName,
      description: `@here /Users/private/secret ${'y'.repeat(400)}`,
    }]))
    await waitFor(() => harness.uploads.length === 1, 'sanitized upload')
    const file = harness.uploads[0]?.body.files[0]
    expect(file?.filename.length).toBeLessThanOrEqual(100)
    // Mention syntax is neutralized (zero-width space breaks the token).
    expect(file?.filename).not.toContain('<@123456789012345678>')
    expect(file?.filename).not.toContain('@everyone')
    const attachment = (harness.uploads[0]?.body.payloadJson as { attachments: Array<{ description?: string }> }).attachments[0]
    expect(attachment?.description?.length).toBeLessThanOrEqual(200)
    // Descriptions are agent prose: mention syntax is neutralized and the
    // text bounded (absolute paths in message *content* are the leak class;
    // this description is not the adapter's own copy).
    expect(attachment?.description).not.toContain('@here')

    // A refused absolute path never reaches message content: only the safe
    // basename may be named.
    const absolute = path.join(root, 'secret-abs.txt')
    const refusalHarness = createHarness(root)
    refusalHarness.deliver(presented([{ path: absolute }], { seq: 2 }))
    await waitFor(() => refusalHarness.lines.length === 1, 'refusal line')
    const content = String(refusalHarness.lines[0]?.body['content'])
    expect(content).toContain('REFUSED:1:secret-abs.txt')
    expect(content).not.toContain(root)
    expect(content).not.toContain('/Users/')
  })

  it('upload passes through the shared REST bucket (same channel chain as renderer writes)', async () => {
    const root = await makeRoot()
    await makeFile(root, 'a.txt', 'a')
    const harness = createHarness(root)
    // One refused file (a silent JSON line) + one upload: both must ride the
    // same shared client instance and the same channel bucket path shape.
    harness.deliver(presented([{ path: 'missing.txt' }, { path: 'a.txt' }]))
    await waitFor(() => harness.uploads.length === 1 && harness.lines.length === 1, 'line + upload')
    expect(harness.lines[0]?.path).toBe('/channels/thread-1/messages')
    expect(harness.uploads[0]?.path).toBe('/channels/thread-1/messages')
    const uploadPayload = harness.uploads[0]?.body.payloadJson as { flags: number; allowed_mentions: unknown }
    // The refusal line is silent too: no notifications, no mention parses.
    expect(uploadPayload.flags).toBe(1 << 12)
    expect(uploadPayload.allowed_mentions).toEqual({ parse: [] })
    expect(harness.lines[0]?.body['flags']).toBe(1 << 12)
    expect(harness.lines[0]?.body['allowed_mentions']).toEqual({ parse: [] })
  })

  it('delivers a live present() from a Web-origin turn on a bound session', async () => {
    // The host appends deliverables/presented for a turn driven from ANY
    // surface (web UI or Discord). The bound thread is the delivery target
    // in both cases — documented behavior, not an origin filter (RT-19).
    const root = await makeRoot()
    await makeFile(root, 'web-report.pdf', '%PDF-1.4')
    const harness = createHarness(root)
    harness.deliver(presented([{ path: 'web-report.pdf' }]))
    await waitFor(() => harness.uploads.length === 1, 'web-origin delivery')
    expect(harness.uploads[0]?.body.files[0]?.filename).toBe('web-report.pdf')
    expect(harness.uploads[0]?.body.files[0]?.contentType).toBe('application/pdf')
    expect(harness.uploads[0]?.path).toBe('/channels/thread-1/messages')
  })

  it('does nothing when fileDelivery.enabled is false (flag-off parity)', async () => {
    const root = await makeRoot()
    await makeFile(root, 'report.txt', 'x')
    const harness = createHarness(root, { enabled: false })
    harness.deliver(presented([{ path: 'report.txt' }]))
    await settle()
    // Setting off is the shipped default: zero root observations, zero
    // reads, zero uploads, zero messages, zero logs — byte-identical.
    expect(harness.uploads).toHaveLength(0)
    expect(harness.lines).toHaveLength(0)
    expect(harness.rootCalls).toHaveLength(0)
    expect(harness.logs).toEqual([])
  })

  it('reports one actionable line when the session root is unavailable, reading nothing', async () => {
    const root = await makeRoot()
    await makeFile(root, 'report.txt', 'x')
    const harness = createHarness(root, {
      rootResult: { outcome: 'unavailable', reason: 'absent' },
    })
    harness.deliver(presented([{ path: 'report.txt' }]))
    await waitFor(() => harness.lines.length === 1, 'root-unavailable line')
    expect(harness.lines[0]?.body['content']).toBe('ROOT-UNAVAILABLE')
    expect(harness.uploads).toHaveLength(0)
    expect(harness.logs).toContain('discord_deliverable_root_unavailable')
  })

  it('ignores a malformed payload without a user line', async () => {
    const root = await makeRoot()
    const harness = createHarness(root)
    harness.deliver({ ...presented([]), data: { turn: 1, callId: 'c', files: 'nope' } })
    harness.deliver({ ...presented([]), data: { turn: 1, callId: 'c', files: [] } })
    harness.deliver({ ...presented([]), data: { turn: 1, callId: 'c', files: [{ path: '' }] } })
    await settle()
    // Only the present tool appends this event, so a malformed payload is a
    // bug: log it, never bother the user with a line.
    expect(harness.uploads).toHaveLength(0)
    expect(harness.lines).toHaveLength(0)
    expect(harness.logs).toContain('discord_deliverable_payload_invalid')
  })

  it('ignores payload entries beyond the present ceiling instead of crashing', async () => {
    const root = await makeRoot()
    const files: Array<{ path: string }> = []
    for (let index = 0; index < MAX_FILES_PER_EVENT + 2; index += 1) {
      const name = `many-${String(index)}.txt`
      await makeFile(root, name, name)
      files.push({ path: name })
    }
    const harness = createHarness(root)
    harness.deliver(presented(files))
    await waitFor(() => harness.uploads.length === MAX_FILES_PER_EVENT / MAX_ATTACHMENTS_PER_MESSAGE, 'ceiling chunk uploads')
    // The declared present ceiling is 8 files: anything beyond is refused,
    // never read, and never breaks the event.
    expect(harness.uploads.flatMap(upload => upload.body.files)).toHaveLength(MAX_FILES_PER_EVENT)
    expect(harness.lines[0]?.body['content']).toContain('REFUSED:2')
  })

  it('never lets a delivery failure throw into the renderer', async () => {
    const root = await makeRoot()
    await makeFile(root, 'report.txt', 'x')
    const harness = createHarness(root, { throwRoot: true })
    expect(() => { harness.deliver(presented([{ path: 'report.txt' }])) }).not.toThrow()
    await waitFor(() => harness.logs.includes('discord_deliverable_threw'), 'threw log')
    expect(harness.uploads).toHaveLength(0)
    expect(harness.lines).toHaveLength(0)
  })

  it('never logs an absolute root path when a deliverable read fails', async () => {
    // HY-3: assert the DETAIL payload, not just the event name. Node fs
    // errors embed the absolute path in `message`; diagnostics carry the
    // stable code only, or a local plugin log leaks the session root.
    const root = await makeRoot()
    const harness = createHarness(root)
    // The declared file cannot be read (missing): the refusal detail names
    // the basename only, never the host path.
    harness.deliver(presented([{ path: 'missing.txt' }]))
    await waitFor(() => harness.logs.includes('discord_deliverable_refused'), 'refused log')
    const refused = harness.logDetails.find(item => item.event === 'discord_deliverable_refused')
    expect(refused?.detail).toEqual({ threadId: 'thread-1', file: 'missing.txt', reason: 'missing' })
    expect(JSON.stringify(refused?.detail)).not.toContain(root)

    // The cause-carrying root diagnostic keeps a stable code: a root that
    // cannot be realpath'd logs ENOENT (the path-bearing message is dropped).
    const missingRoot = path.join(root, 'does-not-exist')
    const rootHarness = createHarness(missingRoot)
    rootHarness.deliver(presented([{ path: 'x.txt' }]))
    await waitFor(() => rootHarness.logs.includes('discord_deliverable_root_unavailable'), 'root-unavailable log')
    const rootFailed = rootHarness.logDetails.find(item => item.event === 'discord_deliverable_root_unavailable')
    expect(rootFailed?.detail).toEqual({ sessionId: 'sess-1', reason: 'unreadable', code: 'ENOENT' })
    expect(JSON.stringify(rootFailed?.detail)).not.toContain(missingRoot)

    // The detached top-level catch logs a code too (a code-less cause is 'error').
    const threwHarness = createHarness(root, { throwRoot: true })
    threwHarness.deliver(presented([{ path: 'missing.txt' }]))
    await waitFor(() => threwHarness.logs.includes('discord_deliverable_threw'), 'threw log')
    const threw = threwHarness.logDetails.find(item => item.event === 'discord_deliverable_threw')
    expect(threw?.detail).toEqual({ threadId: 'thread-1', code: 'error' })

    // The shared helper's cause contract: a real fs/RPC code is preserved; a
    // code-less Error and a string cause degrade to the generic 'error'.
    const secrets = '/abs/secret/session-root'
    expect(errorCode(Object.assign(new Error(`ENOENT: open '${secrets}'`), { code: 'ENOENT' }))).toBe('ENOENT')
    expect(errorCode(new Error(`failed at ${secrets}`))).toBe('error')
    expect(errorCode(`string cause at ${secrets}`)).toBe('error')
    expect(errorCode(undefined)).toBe('error')
    expect(errorCode({ code: '' })).toBe('error')

    // No captured detail for any delivery carries a path fragment or message.
    for (const { detail } of [...harness.logDetails, ...rootHarness.logDetails, ...threwHarness.logDetails]) {
      expect(JSON.stringify(detail)).not.toContain('/')
    }
  })
})
