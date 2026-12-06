/**
 * present()-file delivery (ISSUE-2, default off).
 *
 * The host appends a durable `deliverables/presented` event when a turn
 * presents files. This module turns one *live* event into at most a few
 * silent attachment messages in the bound thread:
 *
 * - at-most-once: snapshot carriers are replay, a duplicate live
 *   `(threadId, seq)` is dropped, and an `unknown` upload is never resent;
 * - fail-closed reads: containment is judged on the realpath of the parent
 *   under the session root, the final component opens with `O_NOFOLLOW`, and
 *   the same fd is `fstat`ed and read — a symlink swap cannot smuggle a
 *   foreign file into the upload;
 * - one actionable line per event on refusal; valid siblings still deliver;
 * - per-file (10 MiB) and per-event (20 MiB) caps; messages carry at most
 *   four attachments, so a legitimate 5–8-file present becomes two messages;
 * - uploads ride the shared REST client's channel bucket (RT-18), so they
 *   never race the renderer's answer traffic; an unobservable POST is
 *   surfaced, never retried.
 *
 * Every failure is contained: delivery runs detached from the renderer and a
 * throw is logged, never propagated.
 */

import { constants } from 'node:fs'
import { open, realpath } from 'node:fs/promises'
import path from 'node:path'

import { ALLOWED_MENTIONS_NONE, DISCORD_SUPPRESS_NOTIFICATIONS_FLAG } from '../policy/disclosure.js'
import { suppressMentionSyntax } from '../policy/suppress.js'
import type { CopyTable } from '../i18n.js'
import type { MultipartBody, SharedRestClient } from '../discord/rest.js'
import type { SessionRootResult } from '../dsh/session-root.js'

/** Per-file upload cap (bytes). */
export const MAX_FILE_BYTES = 10 * 1024 * 1024
/** Aggregate cap across all files of one event (bytes). */
export const MAX_EVENT_TOTAL_BYTES = 20 * 1024 * 1024
/** Discord accepts 10 attachments per message; keep the bucket conservative. */
export const MAX_ATTACHMENTS_PER_MESSAGE = 4
/** The present tool's own ceiling (dsh-tool-present); extras are refused. */
export const MAX_FILES_PER_EVENT = 8
/** FIFO-bounded live-event dedupe (`(threadId, seq)` keys). */
export const DEDUPE_CAPACITY = 256

const MAX_FILENAME_CHARS = 100
const MAX_DESCRIPTION_CHARS = 200
const MAX_NAMES_IN_LINE = 5

export type RefusalReason =
  | 'too-many'
  | 'missing'
  | 'unreadable'
  | 'outside-root'
  | 'symlink'
  | 'not-regular'
  | 'too-large'
  | 'over-total'

export interface DeliverableDeliveryDeps {
  /** Live settings snapshot (`fileDelivery`); off means complete no-op. */
  setting: () => { enabled: boolean }
  /** Session working root, resolved once per event and never cached. */
  resolveRoot: (sessionId: string) => Promise<SessionRootResult>
  /** The process-wide shared REST client (same bucket as renderer writes). */
  rest: () => Promise<SharedRestClient | undefined>
  copy: () => CopyTable
  log: (event: string, detail?: unknown) => void
}

type DeliverableEventInput = {
  sessionId: string
  threadId: string
  data: Record<string, unknown>
  seq?: number
  carrier?: 'snapshot' | 'live'
}

export interface DeliverableDelivery {
  /** Fire-and-forget: the renderer never awaits file delivery. */
  deliver: (input: DeliverableEventInput) => void
}

interface DeclaredFile {
  path: string
  description?: string
}

interface PlannedFile {
  filename: string
  contentType: string
  bytes: Uint8Array
  description?: string
}

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.html': 'text/html',
  '.pdf': 'application/pdf',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.zip': 'application/zip',
}

function mimeOf(filename: string): string {
  return MIME_BY_EXTENSION[path.extname(filename).toLowerCase()] ?? 'application/octet-stream'
}

function truncate(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : text.slice(0, maxChars)
}

/** Display name for one declared path: basename only, neutralized, bounded. */
function safeBasename(declaredPath: string): string {
  const base = suppressMentionSyntax(path.basename(declaredPath)).trim()
  return truncate(base === '' ? 'file' : base, MAX_FILENAME_CHARS)
}

/** Description text: mention-neutralized and bounded (may carry any prose). */
function safeDescription(description: string | undefined): string | undefined {
  if (description === undefined) return undefined
  const cleaned = truncate(suppressMentionSyntax(description).trim(), MAX_DESCRIPTION_CHARS)
  return cleaned === '' ? undefined : cleaned
}

/** The validated `files` array, or undefined when the payload is malformed. */
function declaredFilesOf(data: Record<string, unknown>): DeclaredFile[] | undefined {
  const raw = data['files']
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const files: DeclaredFile[] = []
  for (const entry of raw) {
    if (typeof entry !== 'object' || entry === null) return undefined
    const record = entry as Record<string, unknown>
    const declaredPath = record['path']
    if (typeof declaredPath !== 'string' || declaredPath === '') return undefined
    const description = record['description']
    if (description !== undefined && typeof description !== 'string') return undefined
    files.push({ path: declaredPath, ...(description === undefined ? {} : { description }) })
  }
  return files
}

function errorCode(cause: unknown): string | undefined {
  if (typeof cause !== 'object' || cause === null) return undefined
  const code = (cause as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

/** Map an open(2) failure to the refusal reason (ELOOP = the link itself). */
function openRefusal(cause: unknown): RefusalReason {
  const code = errorCode(cause)
  if (code === 'ELOOP') return 'symlink'
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing'
  return 'unreadable'
}

/** One silent JSON line (refusals/outcomes never ping and never notify). */
async function postSilentLine(
  rest: SharedRestClient,
  threadId: string,
  content: string,
  log: DeliverableDeliveryDeps['log'],
): Promise<void> {
  const posted = await rest.request('POST', `/channels/${threadId}/messages`, {
    content,
    flags: DISCORD_SUPPRESS_NOTIFICATIONS_FLAG,
    allowed_mentions: ALLOWED_MENTIONS_NONE,
  })
  if (posted.outcome !== 'completed') {
    log('discord_deliverable_line_failed', {
      threadId,
      ...(posted.outcome === 'rejected' ? { status: posted.status, code: posted.error.code } : { outcome: posted.outcome }),
    })
  }
}

export function createDeliverableDelivery(deps: DeliverableDeliveryDeps): DeliverableDelivery {
  /** FIFO-bounded live replay fence; insertion order is the eviction order. */
  const seenLiveEvents = new Set<string>()

  async function resolveRootOrRefuse(
    sessionId: string,
    threadId: string,
    rest: SharedRestClient,
    copy: CopyTable,
  ): Promise<{ root: string; rootReal: string } | undefined> {
    const resolved = await deps.resolveRoot(sessionId)
    if (resolved.outcome !== 'resolved') {
      deps.log('discord_deliverable_root_unavailable', { sessionId, reason: resolved.reason })
      await postSilentLine(rest, threadId, copy.fileDeliveryRootUnavailable, deps.log)
      return undefined
    }
    try {
      // Containment is judged against the real root (the host may hand out a
      // symlinked temp path); a root that cannot be realpath'd is unavailable.
      return { root: resolved.root, rootReal: await realpath(resolved.root) }
    } catch (cause) {
      deps.log('discord_deliverable_root_unavailable', { sessionId, reason: 'unreadable', cause: String(cause) })
      await postSilentLine(rest, threadId, copy.fileDeliveryRootUnavailable, deps.log)
      return undefined
    }
  }

  /**
   * Plan one event: validate, read and enforce caps in declared order. Every
   * refusal is collected (one summary line per event), and a refusal never
   * stops the remaining files or the upload of the accepted ones.
   */
  async function planFiles(
    declared: DeclaredFile[],
    root: string,
    rootReal: string,
    threadId: string,
    rest: SharedRestClient,
    copy: CopyTable,
  ): Promise<PlannedFile[]> {
    const planned: PlannedFile[] = []
    const refused: string[] = []
    let runningTotal = 0

    const refuse = (display: string, reason: RefusalReason): void => {
      refused.push(display)
      // Basenames only: a refused path is user-visible text and must never
      // leak an absolute host path into the thread.
      deps.log('discord_deliverable_refused', { threadId, file: display, reason })
    }

    // The present tool's own ceiling is MAX_FILES_PER_EVENT; anything above
    // it is never read and is reported as an over-ceiling refusal.
    for (const extra of declared.slice(MAX_FILES_PER_EVENT)) {
      refuse(safeBasename(extra.path), 'too-many')
    }

    for (const file of declared.slice(0, MAX_FILES_PER_EVENT)) {
      const display = safeBasename(file.path)
      const target = path.isAbsolute(file.path) ? file.path : path.resolve(root, file.path)

      let parentReal: string
      try {
        parentReal = await realpath(path.dirname(target))
      } catch (cause) {
        refuse(display, errorCode(cause) === 'ENOENT' ? 'missing' : 'unreadable')
        continue
      }
      if (parentReal !== rootReal && !parentReal.startsWith(rootReal + path.sep)) {
        refuse(display, 'outside-root')
        continue
      }

      // O_NOFOLLOW + fstat + read on the SAME handle: the final component is
      // never followed, and a swap between validation and use is impossible
      // because the bytes come from the fd that was validated (RT-16).
      let handle: Awaited<ReturnType<typeof open>>
      try {
        handle = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW)
      } catch (cause) {
        refuse(display, openRefusal(cause))
        continue
      }
      try {
        const stat = await handle.stat()
        if (!stat.isFile()) {
          refuse(display, 'not-regular')
          continue
        }
        if (stat.size > MAX_FILE_BYTES) {
          refuse(display, 'too-large')
          continue
        }
        if (runningTotal + stat.size > MAX_EVENT_TOTAL_BYTES) {
          refuse(display, 'over-total')
          continue
        }
        const bytes = new Uint8Array(await handle.readFile())
        // The file may have grown after fstat; enforce both caps on the
        // bytes that would actually be uploaded.
        if (bytes.byteLength > MAX_FILE_BYTES) {
          refuse(display, 'too-large')
          continue
        }
        if (runningTotal + bytes.byteLength > MAX_EVENT_TOTAL_BYTES) {
          refuse(display, 'over-total')
          continue
        }
        runningTotal += bytes.byteLength
        const description = safeDescription(file.description)
        planned.push({
          filename: display,
          contentType: mimeOf(display),
          bytes,
          ...(description === undefined ? {} : { description }),
        })
      } catch (cause) {
        deps.log('discord_deliverable_read_failed', { threadId, file: display, cause: String(cause) })
        refuse(display, 'unreadable')
      } finally {
        try {
          await handle.close()
        } catch (cause) {
          // A close failure after the bytes were read cannot invalidate the
          // delivery; log it (never throw — this runs detached).
          deps.log('discord_deliverable_close_failed', { threadId, cause: String(cause) })
        }
      }
    }

    if (refused.length > 0) {
      const names = refused.slice(0, MAX_NAMES_IN_LINE).join(', ')
        + (refused.length > MAX_NAMES_IN_LINE ? ', …' : '')
      await postSilentLine(rest, threadId, copy.fileDeliveryRefused(names, refused.length), deps.log)
    }
    return planned
  }

  /** Upload the planned files in declared order, <= 4 attachments per message. */
  async function uploadChunks(
    planned: PlannedFile[],
    threadId: string,
    rest: SharedRestClient,
    copy: CopyTable,
  ): Promise<void> {
    for (let start = 0; start < planned.length; start += MAX_ATTACHMENTS_PER_MESSAGE) {
      const chunk = planned.slice(start, start + MAX_ATTACHMENTS_PER_MESSAGE)
      const body: MultipartBody = {
        payloadJson: {
          content: copy.fileDeliveryCaption(chunk.length),
          flags: DISCORD_SUPPRESS_NOTIFICATIONS_FLAG,
          allowed_mentions: ALLOWED_MENTIONS_NONE,
          attachments: chunk.map((file, index) => ({
            id: index,
            ...(file.description === undefined ? {} : { description: file.description }),
          })),
        },
        files: chunk.map(file => ({
          filename: file.filename,
          contentType: file.contentType,
          data: file.bytes,
        })),
      }
      const sent = await rest.requestMultipart<{ id?: string } | undefined>(
        `/channels/${threadId}/messages`,
        body,
      )
      if (sent.outcome === 'completed') {
        deps.log('discord_deliverable_sent', { threadId, files: chunk.length, messageId: sent.body?.id })
        continue
      }
      if (sent.outcome === 'unknown') {
        // The upload may have landed; a resend would duplicate the files and
        // the remaining chunks would widen the ambiguity. Stop and say so.
        deps.log('discord_deliverable_unknown', { threadId, files: chunk.length })
        await postSilentLine(rest, threadId, copy.fileDeliveryUnconfirmed, deps.log)
        return
      }
      deps.log('discord_deliverable_rejected', {
        threadId,
        status: sent.status,
        code: sent.error.code,
        files: chunk.length,
      })
      await postSilentLine(rest, threadId, copy.fileDeliveryRejected, deps.log)
      return
    }
  }

  async function run(input: DeliverableEventInput): Promise<void> {
    const copy = deps.copy()
    const declared = declaredFilesOf(input.data)
    if (declared === undefined) {
      // Only the present tool appends this event: a malformed payload is a
      // bug, not user input — log it and stay silent in the thread.
      deps.log('discord_deliverable_payload_invalid', { sessionId: input.sessionId, threadId: input.threadId })
      return
    }
    const rest = await deps.rest()
    if (rest === undefined) {
      deps.log('discord_deliverable_rest_unavailable', { threadId: input.threadId })
      return
    }
    const resolvedRoot = await resolveRootOrRefuse(input.sessionId, input.threadId, rest, copy)
    if (resolvedRoot === undefined) return
    const planned = await planFiles(declared, resolvedRoot.root, resolvedRoot.rootReal, input.threadId, rest, copy)
    if (planned.length === 0) return
    await uploadChunks(planned, input.threadId, rest, copy)
  }

  return {
    deliver(input) {
      // Flag off is the shipped default: zero reads, uploads, messages.
      if (!deps.setting().enabled) return
      // Snapshot-carried records replay journal history (restart/crash);
      // uploading from one would duplicate files on every reconnect (RT-14).
      if (input.carrier !== 'live') return
      if (typeof input.seq === 'number') {
        const key = `${input.threadId}:${String(input.seq)}`
        if (seenLiveEvents.has(key)) return
        seenLiveEvents.add(key)
        if (seenLiveEvents.size > DEDUPE_CAPACITY) {
          // FIFO eviction: drop the oldest key (bounded memory, no storage).
          for (const oldest of seenLiveEvents) {
            seenLiveEvents.delete(oldest)
            break
          }
        }
      }
      // Detached: the renderer's frame loop must never await file I/O or an
      // upload, and a delivery throw must never escape into it.
      void run(input).catch((cause: unknown) => {
        deps.log('discord_deliverable_threw', { threadId: input.threadId, cause: String(cause) })
      })
    },
  }
}
