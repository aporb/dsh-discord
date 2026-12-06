/**
 * On-demand read-aloud orchestration (ISSUE-7 / #11, PR 11a + 11b).
 *
 * This module is engine-agnostic: the `say` engine lives in
 * `src/voice/tts-say.ts` and the opt-in warm Qwen tier lives in
 * `src/voice/tts-qwen.ts`; both plug into the same `TtsEngine` face. It owns
 * the setting gate, the spoken-text sanitizer and caps (say `tts.lengthCap`,
 * qwen3 `min(tts.lengthCap, 240)`), engine selection with the one-notice
 * `say` fallback, the at-most-once state machine keyed by the interaction's
 * parent message, and the single multipart upload with nonce reconciliation.
 *
 * Invariants:
 * - one upload per answer, ever; `unknown` is reconciled by nonce and, when
 *   the send is not found, reported as terminal `unconfirmed` — never resent,
 *   never claimed delivered;
 * - a definitive rejection/synthesis failure leaves no state, so a later
 *   explicit click may retry (a rejected request was not applied);
 * - nothing here reads `fileDelivery` (its own gate and identity);
 * - logs carry counts/reasons, never answer text or filesystem paths.
 */

import { createHash } from 'node:crypto'

import type { MultipartBody, SharedRestClient } from '../discord/rest.js'
import { newNonce } from '../discord/rest.js'
import type { CopyTable } from '../i18n.js'
import {
  DISCORD_SUPPRESS_NOTIFICATIONS_FLAG,
  ALLOWED_MENTIONS_NONE,
} from '../policy/disclosure.js'
import type { TtsEngineId, TtsSettings } from '../settings.js'

/** How long a registered read-aloud button stays clickable (24 h). */
export const TTS_ANSWER_TTL_MS = 24 * 60 * 60_000
/** Hard cap on any audio upload (Discord's own limit is far larger). */
export const TTS_MAX_OGG_BYTES = 1024 * 1024
/** Bounded at-most-once state map (FIFO eviction). */
export const TTS_DEDUPE_CAPACITY = 256
export const TTS_SAY_TIMEOUT_MS = 8_000
export const TTS_FFMPEG_TIMEOUT_MS = 8_000
/**
 * Budget for one warm Qwen synthesis (PR 11b). At the measured warm RTF
 * (≤ 0.5) the 240-character cap projects to ~8.3 s, leaving ~3.7 s of margin
 * under this timeout; the cap/timeout/RTF invariant test asserts exactly that.
 */
export const TTS_QWEN_TIMEOUT_MS = 12_000
/**
 * The Qwen tier's own speech-text cap. The warm budget cannot cover the say
 * path's 1200-character cap (≈16 s of generation at RTF 0.46), so selecting
 * `engine: qwen3` applies `min(tts.lengthCap, 240)`; longer answers are read
 * from the start with the truncation notice.
 */
export const QWEN_TEXT_CAP = 240

/** A one-time engine setup notice, mapped to copy by the orchestrator. */
export type TtsEngineNotice = { kind: 'voice-unavailable'; voice: string }

/** The engine face: the default `say` engine or the opt-in warm Qwen server. */
export interface TtsEngine {
  readonly id: TtsEngineId
  synthesize(text: string, signal?: AbortSignal): Promise<TtsSynthesisOutcome>
  /** Consume a one-time setup notice (a bad voice, a missing server). */
  takeNotice?(): TtsEngineNotice | undefined
}

export type TtsSynthesisOutcome =
  | { outcome: 'ok'; ogg: Uint8Array }
  | { outcome: 'unavailable' | 'timeout' | 'failed' | 'output-invalid' }

/** Where one spoken-text plan lands after sanitizing and capping. */
export interface TtsSpeechPlan {
  /** Sanitized, capped speech text (empty = nothing to say). */
  text: string
  /** Whether the cap dropped part of the sanitized text. */
  truncated: boolean
  /** The cap that applied (say: `tts.lengthCap`; qwen3: min with 240). */
  cap: number
}

export type TtsDeliverOutcome =
  | { outcome: 'delivered'; engine: TtsEngineId; fallback: boolean }
  | { outcome: 'in-flight' }
  | { outcome: 'already-delivered' }
  | { outcome: 'empty' }
  | { outcome: 'disabled' }
  | { outcome: 'unavailable' }
  | { outcome: 'failed' }
  | { outcome: 'unconfirmed' }

/** Per-answer at-most-once state (`in-flight` clears to nothing on failure). */
type TtsState = 'in-flight' | 'delivered' | 'unconfirmed'

/** The transport outcome after synthesis: engine details are composed above. */
type TtsUploadOutcome =
  | { outcome: 'delivered' }
  | { outcome: 'unconfirmed' }
  | { outcome: 'failed' }

/**
 * Spoken-text sanitizer (TTS-9). The Discord answer is Markdown; speaking it
 * verbatim reads punctuation aloud ("backtick backtick backtick"). Rules:
 * fenced code blocks are replaced by one short notice, inline code keeps its
 * content without the backticks, links flatten to their label, bare URLs
 * become "link", structural markers (headings, quotes, list bullets),
 * emphasis markers and HTML tags are stripped, and whitespace collapses.
 * The interrupted marker (TTS-4) is never spoken.
 */
export function sanitizeSpeechText(text: string): string {
  let out = text
  // The scaffold the renderer appends to an interrupted answer (TTS-4).
  out = out.replace(/\s*\*\(interrupted\)\*/gu, ' ')
  // Fenced code blocks: drop the block, keep a spoken placeholder.
  out = out.replace(/```[\s\S]*?```/gu, (block) => {
    const body = block.replace(/^```[^\n]*\n?/u, '').replace(/```$/u, '').trim()
    return body === '' ? ' ' : ' Code omitted. '
  })
  // Unclosed fence (streaming cut-off text): drop from the fence on.
  out = out.replace(/```[\s\S]*$/u, ' Code omitted. ')
  // Markdown links -> label.
  out = out.replace(/\[([^\]]+)\]\((?:[^)\s]+)(?:\s+"[^"]*")?\)/gu, '$1')
  // Bare URLs -> "link".
  out = out.replace(/\b(?:https?:\/\/|www\.)[^\s<>"')\]]+/giu, 'link')
  // HTML tags.
  out = out.replace(/<\/?[A-Za-z][^>]*>/gu, ' ')
  // Inline code: keep the content, drop the backticks.
  out = out.replace(/`([^`\n]*)`/gu, '$1')
  // Line-leading structural markers (headings, quotes, ordered/unordered lists).
  out = out
    .split('\n')
    .map(line => line
      .replace(/^\s{0,3}#{1,6}\s+/u, '')
      .replace(/^\s{0,3}>\s?/u, '')
      .replace(/^\s{0,3}(?:[-*+]|\d{1,3}[.)])\s+/u, ''))
    .join('\n')
  // Emphasis markers.
  out = out.replace(/[*_~]/gu, '')
  // Collapse whitespace (including every newline) to single spaces.
  return out.replace(/\s+/gu, ' ').trim()
}

/**
 * The effective speech cap for the selected engine: `say` honours
 * `tts.lengthCap`; the Qwen tier is bounded to 240 characters (its warm
 * budget), so a larger `lengthCap` never widens it.
 */
export function effectiveTtsTextCap(settings: TtsSettings): number {
  return settings.engine === 'qwen3'
    ? Math.min(settings.lengthCap, QWEN_TEXT_CAP)
    : settings.lengthCap
}

/**
 * Plan the spoken text: sanitize, then apply the engine's effective cap
 * (`min(settings.lengthCap, engineCap)`). A truncated plan is reported so the
 * upload carries the one-line notice and the registry stores only the speech
 * text that will actually be synthesized.
 */
export function planTtsSpeechText(
  fullText: string,
  settings: TtsSettings,
  engineCap: number = effectiveTtsTextCap(settings),
): TtsSpeechPlan {
  const cap = Math.min(settings.lengthCap, engineCap)
  const sanitized = sanitizeSpeechText(fullText)
  if (sanitized.length <= cap) return { text: sanitized, truncated: false, cap }
  const cut = sanitized.slice(0, cap)
  // Never split a surrogate pair at the boundary.
  const last = cut.charCodeAt(cut.length - 1)
  const text = last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut
  return { text: text.trim(), truncated: true, cap }
}

/**
 * The at-most-once identity of one answer's audio: the interaction's parent
 * message id plus the sanitized/capped text hash (TTS-7). A continuation's
 * button carries the continuation message id, so two answers can never share
 * one key even with identical text.
 */
export function ttsRequestKey(componentMessageId: string, text: string): string {
  return `${componentMessageId}:${createHash('sha256').update(text, 'utf8').digest('hex')}`
}

/** The service face the interaction router calls. */
export interface TtsService {
  deliver(input: {
    threadId: string
    answerMessageId: string
    text: string
    settings: TtsSettings
  }): Promise<TtsDeliverOutcome>
}

interface TtsServiceDeps {
  say: TtsEngine
  qwen: TtsEngine
  rest: () => Promise<SharedRestClient | undefined>
  /** Nonce reconciliation for one unobservable upload; undefined = no evidence. */
  findSentByNonce: (channelId: string, nonce: string) => Promise<string | undefined>
  copy: () => CopyTable
  log: (event: string, detail?: unknown) => void
  nowMs?: () => number
  /** Injectable opaque nonce source (tests); defaults to the REST helper. */
  newNonce?: () => string
  /** Plugin-lifetime abort: kills synthesis and forbids post-dispose upload. */
  signal?: AbortSignal
}

/** Map a synthesis failure onto the caller-facing outcome and log it. */
function failureOutcome(outcome: Exclude<TtsSynthesisOutcome, { outcome: 'ok' }>): 'unavailable' | 'failed' {
  return outcome.outcome === 'unavailable' ? 'unavailable' : 'failed'
}

/** An engine's `ok` bytes must be a non-empty Ogg/Opus payload ≤ 1 MiB. */
function isValidOgg(ogg: Uint8Array): boolean {
  const magic = String.fromCharCode(ogg[0] ?? 0, ogg[1] ?? 0, ogg[2] ?? 0, ogg[3] ?? 0)
  return magic === 'OggS' && ogg.byteLength > 0 && ogg.byteLength <= TTS_MAX_OGG_BYTES
}

export function createTtsService(deps: TtsServiceDeps): TtsService {
  const nowMs = deps.nowMs ?? (() => Date.now())
  /** Read through a call so TS does not narrow across the awaits below. */
  const isAborted = (): boolean => deps.signal?.aborted === true

  /** Compose the delivered outcome (the upload helper stays transport-only). */
  function delivered(engine: TtsEngineId, fallback: boolean): TtsDeliverOutcome {
    return { outcome: 'delivered', engine, fallback }
  }
  const makeNonce = deps.newNonce ?? newNonce
  /** Bounded at-most-once state: insertion order is the FIFO order. */
  const states = new Map<string, TtsState>()
  /** One synthesis in flight process-wide; different answers queue behind it. */
  let queue: Promise<unknown> = Promise.resolve()
  /** One voice-unavailable line per process (the click is the only trigger). */
  let voiceNoticePosted = false

  function setState(key: string, value: TtsState): void {
    states.delete(key)
    states.set(key, value)
    while (states.size > TTS_DEDUPE_CAPACITY) {
      const oldest = states.keys().next().value
      if (oldest === undefined) break
      states.delete(oldest)
    }
  }

  function clearState(key: string): void {
    states.delete(key)
  }

  /** One silent chat line (never retried; failures only logged). */
  async function postSilentLine(rest: SharedRestClient, threadId: string, content: string): Promise<boolean> {
    const sent = await rest.request<{ id?: string } | undefined>(
      'POST',
      `/channels/${threadId}/messages`,
      {
        content,
        flags: DISCORD_SUPPRESS_NOTIFICATIONS_FLAG,
        allowed_mentions: ALLOWED_MENTIONS_NONE,
        nonce: makeNonce(),
      },
    )
    if (sent.outcome === 'completed') return true
    // An unconfirmed notice line is not worth a reconciliation query: the
    // line is advisory and the audio itself carries the same news.
    deps.log('discord_tts_notice_failed', {
      reason: sent.outcome === 'rejected' ? `HTTP ${String(sent.status)}` : sent.reason,
    })
    return false
  }

  /** Surface a one-time engine setup notice (bad voice) once per process. */
  async function takeEngineNotice(engine: TtsEngine, rest: SharedRestClient, threadId: string): Promise<void> {
    const notice = engine.takeNotice?.()
    if (notice === undefined) return
    if (voiceNoticePosted) return
    voiceNoticePosted = true
    await postSilentLine(rest, threadId, deps.copy().ttsVoiceUnavailable(notice.voice))
  }

  /** Synthesize with one engine; the gate/plan/dedupe work happens above. */
  async function synthesize(
    engine: TtsEngine,
    text: string,
  ): Promise<TtsSynthesisOutcome> {
    if (deps.signal?.aborted === true) return { outcome: 'failed' }
    return engine.synthesize(text, deps.signal)
  }

  async function runUpload(
    threadId: string,
    plan: TtsSpeechPlan,
    ogg: Uint8Array,
  ): Promise<TtsUploadOutcome> {
    const rest = await deps.rest()
    if (rest === undefined) {
      deps.log('discord_tts_failed', { reason: 'rest-unavailable' })
      return { outcome: 'failed' }
    }
    const copy = deps.copy()
    const nonce = makeNonce()
    const shortId = createHash('sha256').update(plan.text, 'utf8').digest('hex').slice(0, 8)
    const payloadJson = {
      content: plan.truncated
        ? `${copy.ttsCaption}\n${copy.ttsTruncated(plan.cap)}`
        : copy.ttsCaption,
      flags: DISCORD_SUPPRESS_NOTIFICATIONS_FLAG,
      allowed_mentions: ALLOWED_MENTIONS_NONE,
      nonce,
      attachments: [{ id: 0, description: copy.ttsAttachmentDescription }],
    }
    const body: MultipartBody = {
      payloadJson,
      files: [{
        filename: `reply-${shortId}.ogg`,
        contentType: 'audio/ogg',
        data: ogg,
      }],
    }
    const sent = await rest.requestMultipart<{ id?: string } | undefined>(
      `/channels/${threadId}/messages`,
      body,
    )
    if (sent.outcome === 'completed') {
      deps.log('discord_tts_uploaded', { bytes: ogg.byteLength })
      return { outcome: 'delivered' }
    }
    if (sent.outcome === 'unknown') {
      const found = await deps.findSentByNonce(threadId, nonce)
      deps.log('discord_tts_upload_unknown', { found: found !== undefined })
      if (found !== undefined) return { outcome: 'delivered' }
      // The upload may or may not exist; never resend, never claim success.
      return { outcome: 'unconfirmed' }
    }
    deps.log('discord_tts_failed', { reason: 'upload-rejected' })
    return { outcome: 'failed' }
  }

  /** The serialized body of one deliberate click. */
  async function deliverOnce(input: {
    threadId: string
    answerMessageId: string
    plan: TtsSpeechPlan
    settings: TtsSettings
    key: string
  }): Promise<TtsDeliverOutcome> {
    const { threadId, plan, settings, key } = input
    let engine: TtsEngine = deps.say
    let fallback = false
    // Opt-in tier: try the warm server, fall back to `say` on any failure.
    if (settings.engine === 'qwen3') {
      const restProbe = await deps.rest()
      const qwenOutcome = await synthesize(deps.qwen, plan.text)
      // An `ok` result is still validated here: an engine bug must not upload
      // junk, and invalid bytes are a Qwen failure that falls back to `say`.
      if (qwenOutcome.outcome === 'ok' && isValidOgg(qwenOutcome.ogg)) {
        engine = deps.qwen
        deps.log('discord_tts_synthesized', {
          engine: 'qwen3',
          chars: plan.text.length,
          bytes: qwenOutcome.ogg.byteLength,
        })
        const uploaded = await runUpload(threadId, plan, qwenOutcome.ogg)
        if (uploaded.outcome === 'delivered') {
          setState(key, 'delivered')
          return delivered('qwen3', false)
        }
        if (uploaded.outcome === 'unconfirmed') {
          setState(key, 'unconfirmed')
          return { outcome: 'unconfirmed' }
        }
        clearState(key)
        return { outcome: 'failed' }
      }
      fallback = true
      deps.log('discord_tts_fallback', {
        engine: 'qwen3',
        reason: qwenOutcome.outcome === 'ok' ? 'output-invalid' : qwenOutcome.outcome,
      })
      if (restProbe !== undefined) {
        // One silent line: the answer itself is unaffected.
        await postSilentLine(restProbe, threadId, deps.copy().ttsQwenFallback)
      }
    }
    if (isAborted()) {
      deps.log('discord_tts_aborted', { phase: 'before-synthesis' })
      clearState(key)
      return { outcome: 'failed' }
    }
    const startedMs = nowMs()
    const outcome = await synthesize(engine, plan.text)
    if (outcome.outcome !== 'ok') {
      deps.log('discord_tts_failed', { reason: outcome.outcome, engine: engine.id })
      clearState(key)
      return { outcome: failureOutcome(outcome) }
    }
    const ogg = outcome.ogg
    if (isAborted()) {
      deps.log('discord_tts_aborted', { phase: 'after-synthesis' })
      clearState(key)
      return { outcome: 'failed' }
    }
    // Output validation happens here too: an engine bug must not upload junk.
    if (!isValidOgg(ogg)) {
      deps.log('discord_tts_failed', { reason: 'output-invalid', engine: engine.id })
      clearState(key)
      return { outcome: 'failed' }
    }
    // A voice the OS silently substitutes is reported once, actionably.
    const restForNotice = await deps.rest()
    if (restForNotice !== undefined) await takeEngineNotice(engine, restForNotice, threadId)
    deps.log('discord_tts_synthesized', {
      engine: engine.id,
      chars: plan.text.length,
      ms: nowMs() - startedMs,
      bytes: ogg.byteLength,
      ...(fallback ? { fallback: true } : {}),
    })
    const uploaded = await runUpload(threadId, plan, ogg)
    if (uploaded.outcome === 'delivered') {
      setState(key, 'delivered')
      return delivered(engine.id, fallback)
    }
    if (uploaded.outcome === 'unconfirmed') {
      setState(key, 'unconfirmed')
      return { outcome: 'unconfirmed' }
    }
    clearState(key)
    return { outcome: 'failed' }
  }

  return {
    async deliver(input) {
      if (!input.settings.enabled) return { outcome: 'disabled' }
      const plan = planTtsSpeechText(input.text, input.settings)
      if (plan.text === '') return { outcome: 'empty' }
      const key = ttsRequestKey(input.answerMessageId, plan.text)
      const state = states.get(key)
      if (state === 'in-flight') return { outcome: 'in-flight' }
      if (state === 'delivered') return { outcome: 'already-delivered' }
      // TTS-5: unconfirmed is terminal — no retry, no second upload.
      if (state === 'unconfirmed') return { outcome: 'unconfirmed' }
      setState(key, 'in-flight')
      // Serialize: one synthesis process-wide; different answers queue.
      const run = queue.then(async (): Promise<TtsDeliverOutcome> => {
        if (states.get(key) !== 'in-flight') {
          const settled = states.get(key)
          return settled === 'delivered'
            ? { outcome: 'already-delivered' }
            : settled === 'unconfirmed' ? { outcome: 'unconfirmed' } : { outcome: 'failed' }
        }
        return deliverOnce({
          threadId: input.threadId,
          answerMessageId: input.answerMessageId,
          plan,
          settings: input.settings,
          key,
        })
      })
      queue = run.then(() => undefined, () => undefined)
      return run
    },
  }
}
