/**
 * The session mainline (Phase 1 composition): the one orchestrator both
 * Discord ingress paths share. `admitMention` walks a bound-channel mention
 * through intent claim → thread creation → session creation → at-most-once
 * prompt → adapter-owned turn registration; `continueInThread` queues every
 * later Thread message through the same idempotent prompt flow. Each step's
 * outcome surfaces as a value so the Discord layer can answer honestly —
 * nothing here retries or invents a fourth state.
 */

import type { createThreadCreationFlow, ThreadCreationResult } from './thread-creation.js'
import type { createSessionCreationFlow, SessionCreationResult } from './session-creation.js'
import type { createPromptSubmissionFlow, PromptRequestImage, PromptSubmissionResult } from './prompt-submission.js'
import type { MainlineVoiceCollector } from './voice-notes.js'
import type { TurnTracker } from './turn-ownership.js'
import { hashPayload } from '../state/intents.js'
import { safeTitle } from '../policy/disclosure.js'

/** Declared image metadata as carried on the normalized wire message. */
export interface MainlineWireImage {
  url: string
  filename: string
  declaredSize: number
  contentType: string
}

/** Declared text-file metadata as carried on the normalized wire message (16.114). */
export interface MainlineWireFile {
  url: string
  filename: string
  declaredSize: number
  contentType: string
}

/** Declared audio metadata (voice note) as carried on the normalized message. */
export interface MainlineWireAudio {
  url: string
  filename: string
  declaredSize: number
  contentType: string
  durationSecs?: number
}

/** One collected image, ready for submission. */
export type MainlineImage = PromptRequestImage

/**
 * The bounded text-file collection boundary (16.114): declared metadata in,
 * labelled text parts out. The composition root implements it over the
 * allowlisted download boundary; this layer never touches the network.
 */
export interface MainlineFileCollector {
  collect(request: {
    attachments: ReadonlyArray<MainlineWireFile>
  }): Promise<
    | { outcome: 'collected'; texts: ReadonlyArray<string> }
    | { outcome: 'failed'; reason: string }
  >
}

/**
 * The bounded collection boundary (design.md §12, 16.50): declared wire
 * metadata goes in, base64-encoded images come out. The composition root
 * implements it over the safe-download boundary — this layer never touches
 * the network itself.
 */
export interface MainlineImageCollector {
  collect(request: {
    attachments: ReadonlyArray<{ url: string; declaredSize: number; contentType: string }>
  }): Promise<
    | { outcome: 'collected'; images: ReadonlyArray<MainlineImage> }
    | { outcome: 'failed'; reason: string }
  >
}

export interface SessionMainlineDeps {
  threads: ReturnType<typeof createThreadCreationFlow>
  sessions: ReturnType<typeof createSessionCreationFlow>
  prompts: ReturnType<typeof createPromptSubmissionFlow>
  turns: TurnTracker
  images: MainlineImageCollector
  files: MainlineFileCollector
  /** Voice-note pipeline (ISSUE-6 / #10); absent only in text-only fakes. */
  voice?: MainlineVoiceCollector | undefined
}

export type MentionMainlineResult =
  | { outcome: 'admitted'; threadId: string; sessionId: string }
  | { outcome: 'thread-conflict' }
  | { outcome: 'thread-failed' }
  | { outcome: 'session-rejected' }
  | { outcome: 'session-unknown' }
  | { outcome: 'prompt-rejected'; code?: string; detail?: string }
  | { outcome: 'prompt-unknown' }
  | { outcome: 'image-failed'; reason: string }
  | { outcome: 'file-failed'; reason: string }

export interface MentionMainlineRequest {
  applicationId: string
  guildId: string
  /** The bound project channel the mention arrived in. */
  channelId: string
  messageId: string
  authorId: string
  workspaceId: string
  prompt: string
  /** Declared image attachments (16.50); omitted for text-only mentions. */
  images?: ReadonlyArray<MainlineWireImage>
  /** Declared text-file attachments (16.114); omitted when none. */
  files?: ReadonlyArray<MainlineWireFile>
}

export type ContinuationMainlineResult =
  | { outcome: 'queued' }
  | { outcome: 'already-submitted' }
  | { outcome: 'conflict' }
  | { outcome: 'rejected'; code?: string; detail?: string }
  | { outcome: 'unknown' }
  | { outcome: 'image-failed'; reason: string }
  | { outcome: 'file-failed'; reason: string }
  | { outcome: 'voice-failed'; reason: string }
  | { outcome: 'voice-unavailable'; reason: string }

export interface ContinuationMainlineRequest {
  applicationId: string
  guildId: string
  threadId: string
  sessionId: string
  messageId: string
  prompt: string
  /** Declared image attachments (16.50); omitted for text-only messages. */
  images?: ReadonlyArray<MainlineWireImage>
  /** Declared text-file attachments (16.114); omitted when none. */
  files?: ReadonlyArray<MainlineWireFile>
  /** Declared voice-note audio (ISSUE-6 / #10); omitted for text-only messages. */
  voice?: ReadonlyArray<MainlineWireAudio>
}

/**
 * The stable, adapter-owned request id for a submitted prompt: derived from
 * the Discord message id, recorded on the intent before the DSH call, and
 * echoed by the Host onto the durable `user/message` (`source.rpcId`).
 */
export function requestIdFor(messageId: string): string {
  return `discord:${messageId}`
}

/** Register the turn after an accepted submission; a second claim is a no-op. */
function ownTurn(deps: SessionMainlineDeps, turn: { sessionId: string; requestId: string; threadId: string }): void {
  deps.turns.register(turn)
}

function mapSubmission(result: PromptSubmissionResult): ContinuationMainlineResult {
  if (result.outcome === 'accepted') return { outcome: 'queued' }
  if (result.outcome === 'already-submitted') return { outcome: 'already-submitted' }
  if (result.outcome === 'conflict') return { outcome: 'conflict' }
  if (result.outcome === 'unconfirmed') return { outcome: 'unknown' }
  if (result.outcome === 'rejected') {
    return {
      outcome: 'rejected',
      ...(result.code === undefined ? {} : { code: result.code }),
      ...(result.detail === undefined ? {} : { detail: result.detail }),
    }
  }
  return { outcome: 'unknown' }
}

/**
 * Collect the request's declared text files through the bounded boundary.
 * A text-only request never touches the collector; a failed collection is a
 * first-class outcome so no silently degraded submission is sent.
 */
async function collectRequestFiles(
  deps: SessionMainlineDeps,
  files: ReadonlyArray<MainlineWireFile>,
): Promise<{ outcome: 'collected'; texts: ReadonlyArray<string> } | { outcome: 'file-failed'; reason: string }> {
  if (files.length === 0) return { outcome: 'collected', texts: [] }
  const collected = await deps.files.collect({ attachments: files })
  if (collected.outcome !== 'collected') return { outcome: 'file-failed', reason: collected.reason }
  return collected
}

/**
 * Collect the request's declared images through the bounded boundary. A
 * text-only request never touches the collector; a failed collection is a
 * first-class outcome so no degraded text-only submission is sent silently.
 */
async function collectRequestImages(
  deps: SessionMainlineDeps,
  images: ReadonlyArray<MainlineWireImage>,
): Promise<{ outcome: 'collected'; images: ReadonlyArray<MainlineImage> } | { outcome: 'image-failed'; reason: string }> {
  if (images.length === 0) return { outcome: 'collected', images: [] }
  const collected = await deps.images.collect({
    attachments: images.map(({ url, declaredSize, contentType }) => ({ url, declaredSize, contentType })),
  })
  if (collected.outcome !== 'collected') return { outcome: 'image-failed', reason: collected.reason }
  return collected
}

/** Collect a voice note through the pipeline; never submits anything itself. */
async function collectRequestVoice(
  deps: SessionMainlineDeps,
  request: ContinuationMainlineRequest,
  threadId: string,
): Promise<
  | { outcome: 'collected'; prompt: string }
  | { outcome: 'voice-failed'; reason: string }
  | { outcome: 'voice-unavailable'; reason: string }
  | { outcome: 'duplicate' }
> {
  const audio = request.voice ?? []
  if (audio.length === 0) return { outcome: 'collected', prompt: request.prompt }
  const collector = deps.voice
  if (collector === undefined) return { outcome: 'voice-unavailable', reason: 'service-absent' }
  const collected = await collector.collect({
    messageId: request.messageId,
    threadId,
    audio,
    text: request.prompt,
  })
  if (collected.outcome === 'duplicate') return { outcome: 'duplicate' }
  if (collected.outcome === 'voice-failed') return { outcome: 'voice-failed', reason: collected.reason }
  if (collected.outcome === 'voice-unavailable') return { outcome: 'voice-unavailable', reason: collected.reason }
  return { outcome: 'collected', prompt: collected.prompt }
}

export function createSessionMainline(deps: SessionMainlineDeps): {
  admitMention(request: MentionMainlineRequest): Promise<MentionMainlineResult>
  continueInThread(request: ContinuationMainlineRequest): Promise<ContinuationMainlineResult>
} {
  /** One FIFO chain per thread id (all content types); entries self-clean. */
  const continuations = new Map<string, Promise<void>>()
  return {
    async admitMention(request) {
      const declaredImages = request.images ?? []
      const declaredFiles = request.files ?? []
      const images = await collectRequestImages(deps, declaredImages)
      if (images.outcome !== 'collected') return images
      const files = await collectRequestFiles(deps, declaredFiles)
      if (files.outcome !== 'collected') return files

      // The source message id is the durable intent: one thread per message,
      // deterministic recovery on redelivery (design.md §4, §10). An
      // attachment-only mention names the thread after its first file's name.
      const title = request.prompt !== '' ? request.prompt : (declaredImages[0]?.filename ?? declaredFiles[0]?.filename ?? '')
      const thread: ThreadCreationResult = await deps.threads.ensureThread({
        sourceMessageId: request.messageId,
        contentHash: await hashPayload({ prompt: request.prompt, images: declaredImages, files: declaredFiles }),
        guildId: request.guildId,
        parentChannelId: request.channelId,
        threadName: safeTitle(title),
        creatorUserId: request.authorId,
      })
      if (thread.outcome === 'conflict') return { outcome: 'thread-conflict' }
      if (thread.outcome !== 'created' && thread.outcome !== 'recovered') {
        return { outcome: 'thread-failed' }
      }
      const threadId = thread.threadId

      const scope = { applicationId: request.applicationId, guildId: request.guildId, threadId }
      const session: SessionCreationResult = await deps.sessions.ensureSession({
        scope,
        workspaceId: request.workspaceId,
        createdBy: request.authorId,
        nowMs: Date.now(),
      })
      if (session.outcome === 'rejected') return { outcome: 'session-rejected' }
      if (session.outcome === 'unknown') return { outcome: 'session-unknown' }
      const sessionId = session.sessionId

      const requestId = requestIdFor(request.messageId)
      const submitted = await deps.prompts.submitOnce({
        requestId,
        sessionId,
        prompt: request.prompt,
        ...(images.images.length > 0 ? { images: images.images } : {}),
        ...(files.texts.length > 0 ? { textParts: files.texts } : {}),
      })
      if (submitted.outcome === 'accepted') {
        ownTurn(deps, { sessionId, requestId, threadId })
        return { outcome: 'admitted', threadId, sessionId }
      }
      // A replay lands here with `already-submitted`: the binding and thread
      // still exist, and the intent record PROVES the prompt was admitted,
      // so the visible state is identical to the first admit.
      if (submitted.outcome === 'already-submitted') {
        return { outcome: 'admitted', threadId, sessionId }
      }
      // A crash-parked (claimed) or unconfirmed (unknown) intent proves
      // nothing — the redelivery must not claim admission it cannot
      // evidence, or the user's prompt vanishes behind a success story.
      if (submitted.outcome === 'unconfirmed') {
        return { outcome: 'prompt-unknown' }
      }
      if (submitted.outcome === 'conflict') return { outcome: 'thread-conflict' }
      if (submitted.outcome === 'rejected') {
        return {
          outcome: 'prompt-rejected',
          ...(submitted.code === undefined ? {} : { code: submitted.code }),
          ...(submitted.detail === undefined ? {} : { detail: submitted.detail }),
        }
      }
      return { outcome: 'prompt-unknown' }
    },

    async continueInThread(request) {
      // Per-thread FIFO (STT-2): EVERY continuation — text, image/file, voice
      // — traverses one chain per thread id, so a slow voice transcription can
      // never let a later text message overtake the earlier turn. The entry is
      // deleted on settle (self-cleaning); a throwing task does not break the
      // chain for the messages behind it.
      const threadId = request.threadId
      const previous = continuations.get(threadId) ?? Promise.resolve()
      const run = async (): Promise<ContinuationMainlineResult> => {
        const images = await collectRequestImages(deps, request.images ?? [])
        if (images.outcome !== 'collected') return images
        const files = await collectRequestFiles(deps, request.files ?? [])
        if (files.outcome !== 'collected') return files
        const voice = await collectRequestVoice(deps, request, threadId)
        if (voice.outcome === 'duplicate') return { outcome: 'already-submitted' }
        if (voice.outcome === 'voice-failed') return voice
        if (voice.outcome === 'voice-unavailable') return voice

        const requestId = requestIdFor(request.messageId)
        const submitted = await deps.prompts.submitOnce({
          requestId,
          sessionId: request.sessionId,
          prompt: voice.prompt,
          ...(images.images.length > 0 ? { images: images.images } : {}),
          ...(files.texts.length > 0 ? { textParts: files.texts } : {}),
        })
        if (submitted.outcome === 'accepted') {
          ownTurn(deps, { sessionId: request.sessionId, requestId, threadId })
        }
        return mapSubmission(submitted)
      }
      const result = previous.then(run, run)
      const marker = result.then(() => undefined, () => undefined)
      continuations.set(threadId, marker)
      // Compare-and-delete: a continuation appended at settle time is not
      // orphaned by this cleanup (it replaced the map entry).
      void marker.then(() => {
        if (continuations.get(threadId) === marker) continuations.delete(threadId)
      })
      return result
    },
  }
}
