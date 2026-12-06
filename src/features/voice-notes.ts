/**
 * Discord voice-note pipeline (ISSUE-6 / #10): one inbound voice note →
 * transcript → prompt, with exactly one visible line per note and no audio
 * bytes anywhere but memory.
 *
 * Order (fail closed, cheapest first): setting → attachment count → declared
 * size → wire duration → allowlisted audio download → decode → canonical-WAV
 * validation → pinned local English provider → bounded preparation wait →
 * transcribe → trim → prompt. Every failure is a value; nothing throws.
 *
 * The STT surface is a structural face: no `@deepseek-ai/dsh-*` runtime
 * import. The ack/Heard/failure line lifecycle lives in `voice-ui.ts`; this
 * module only decides the content. A bounded in-memory message-id set skips a
 * redelivered live note entirely (no second ack, no second transcript); the
 * prompt's at-most-once machinery stays in the mainline/intent layer.
 */

import type { CopyTable } from '../i18n.js'
import { suppressMentionSyntax } from '../policy/suppress.js'
import { validateCanonicalWav, type DecodeAudioPort } from './voice-decode.js'
import type { VoiceUiPort } from './voice-ui.js'

export const VOICE_PROVIDER_ID = 'sensevoice-local'
export const VOICE_LANGUAGE = 'en'
/** Hard input cap (declared wire size and actual download size). */
export const VOICE_MAX_INPUT_BYTES = 4 * 1024 * 1024
/** Hard duration cap: strictly more than this is refused, never truncated. */
export const VOICE_MAX_SECONDS = 120
/** Host canonical-WAV cap (decoded). */
export const VOICE_MAX_WAV_BYTES = 4 * 1024 * 1024
/** Network/decode/transcribe wall-clock bounds. */
export const VOICE_DOWNLOAD_TIMEOUT_MS = 10_000
export const VOICE_DECODE_TIMEOUT_MS = 10_000
export const VOICE_TRANSCRIBE_TIMEOUT_MS = 20_000
/** First-use model preparation wait (bounded; user sees "preparing…"). */
export const VOICE_PREPARE_WAIT_MS = 60_000
export const VOICE_PREPARE_POLL_MS = 250
/** Bounded in-memory redelivery fence. */
export const VOICE_DEDUPE_CAPACITY = 256
/** Heard quote bound (the transcript in the prompt is unbounded user content). */
export const VOICE_QUOTE_MAX_CHARS = 600
/** Audio media types the download boundary accepts. */
export const VOICE_MEDIA_TYPES: ReadonlySet<string> = new Set(['audio/ogg', 'audio/opus', 'audio/mp4'])

/** Declared wire audio metadata as routed from the normalized message. */
export interface VoiceWireAudio {
  url: string
  filename: string
  declaredSize: number
  contentType: string
  durationSecs?: number
}

/** Structural slice of the host `speechToText` service. */
export interface DshSpeechProviderInfo {
  id: string
  name?: string
  /** Registry location: 'host-local' is required; any other value is refused. */
  location: string
  languages: readonly string[]
}

export interface DshSpeechProviderView extends DshSpeechProviderInfo {
  preparation?: { phase?: string } | undefined
}

export interface DshSpeechSnapshot {
  providers: ReadonlyArray<DshSpeechProviderView>
}

export interface DshSpeechSpec {
  provider: { info: DshSpeechProviderInfo }
  audio: Uint8Array
  language: string
}

export interface DshSpeechTranscript {
  text: string
  audioSeconds: number
  inferenceSeconds: number
}

export interface DshSpeechToTextFace {
  snapshot(): DshSpeechSnapshot
  resolve(request: { audio: Uint8Array; providerId?: string; language?: string }): DshSpeechSpec
  transcribe(spec: DshSpeechSpec, signal: AbortSignal): Promise<DshSpeechTranscript>
  prepare?(providerId: string): void
  cancelPreparation?(providerId: string): Promise<void>
}

/** Download boundary outcome for one audio attachment. */
export type VoiceDownloadResult =
  | { outcome: 'downloaded'; mediaType: string; body: Uint8Array }
  | { outcome: 'too-large' }
  | { outcome: 'aborted' }
  | { outcome: 'malformed-url' }
  | { outcome: 'rejected-host' }
  | { outcome: 'unsupported-media-type' }
  | { outcome: 'too-many-redirects' }
  | { outcome: 'network-error' }
  | { outcome: 'http-error'; status: number }

export type VoiceFailureReason =
  | 'disabled'
  | 'missing'
  | 'too-many'
  | 'too-large'
  | 'too-long'
  | 'unsupported-codec'
  | 'decode-unavailable'
  | 'decode-failed'
  | 'invalid-wav'
  | 'download-failed'
  | 'stt-failed'
  | 'timeout'
  | 'empty-transcript'
  | 'aborted'

export type VoiceUnavailableReason = 'service-absent' | 'provider-absent' | 'prepare-failed'

export type VoiceCollectResult =
  | {
    outcome: 'collected'
    prompt: string
    transcript: string
    audioSeconds: number
    inferenceSeconds: number
  }
  | { outcome: 'duplicate' }
  | { outcome: 'voice-failed'; reason: VoiceFailureReason }
  | { outcome: 'voice-unavailable'; reason: VoiceUnavailableReason }

export interface VoiceNoteRequest {
  messageId: string
  threadId: string
  audio: ReadonlyArray<VoiceWireAudio>
  /** Pre-existing message text; the transcript follows it as its own paragraph. */
  text: string
}

/** The collector the session mainline invokes inside its per-thread queue. */
export interface MainlineVoiceCollector {
  collect(request: VoiceNoteRequest): Promise<VoiceCollectResult>
}

export interface VoiceNoteDeps {
  setting: () => { enabled: boolean }
  fetchAttachment: (request: {
    url: string
    allowedMediaTypes: ReadonlySet<string>
    maxBytes: number
    declaredBytes: number
    signal?: AbortSignal
  }) => Promise<VoiceDownloadResult>
  decode: DecodeAudioPort
  speech: DshSpeechToTextFace | undefined
  ui: VoiceUiPort
  copy: CopyTable
  log: (event: string, detail?: unknown) => void
  /** Plugin-lifetime signal: aborts download/decode/transcribe on disposal. */
  lifetime?: AbortSignal | undefined
  nowMs?: () => number
  prepareWaitMs?: number
  pollIntervalMs?: number
}

/** Heard-quote shaping: neutralize mention syntax, trim, bound the length. */
export function neutralizeVoiceQuote(transcript: string): string {
  const cleaned = suppressMentionSyntax(transcript.trim())
  return cleaned.length > VOICE_QUOTE_MAX_CHARS
    ? `${cleaned.slice(0, VOICE_QUOTE_MAX_CHARS)}…`
    : cleaned
}

/** Read the plugin-lifetime abort state without narrowing the property. */
function aborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => { setTimeout(resolve, ms) })
}

function combinedSignal(lifetime: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs)
  return lifetime === undefined ? timeout : AbortSignal.any([lifetime, timeout])
}

function snapshotOf(speech: DshSpeechToTextFace): DshSpeechSnapshot | undefined {
  try {
    return speech.snapshot()
  } catch {
    return undefined
  }
}

function providerOf(snapshot: DshSpeechSnapshot | undefined): DshSpeechProviderView | undefined {
  return snapshot?.providers.find(provider => provider.id === VOICE_PROVIDER_ID)
}

function phaseOf(provider: DshSpeechProviderView): string {
  return provider.preparation?.phase ?? 'ready'
}

function isReady(phase: string): boolean {
  return phase === 'ready' || phase === 'standby'
}

function isFailed(phase: string): boolean {
  return phase === 'failed' || phase === 'cancelled'
}

/** Bounded poll for readiness; prepare() was already asked to start the work. */
async function waitForReady(
  speech: DshSpeechToTextFace,
  lifetime: AbortSignal | undefined,
  waitMs: number,
  pollMs: number,
): Promise<boolean> {
  const deadline = Date.now() + waitMs
  for (;;) {
    if (aborted(lifetime)) return false
    const provider = providerOf(snapshotOf(speech))
    if (provider !== undefined) {
      const phase = phaseOf(provider)
      if (isReady(phase)) return true
      if (isFailed(phase)) return false
    }
    if (Date.now() >= deadline) return false
    await sleep(pollMs)
  }
}

export function createVoiceNotes(deps: VoiceNoteDeps): MainlineVoiceCollector {
  const seen = new Set<string>()
  const nowMs = deps.nowMs ?? (() => Date.now())
  const prepareWaitMs = deps.prepareWaitMs ?? VOICE_PREPARE_WAIT_MS
  const pollMs = deps.pollIntervalMs ?? VOICE_PREPARE_POLL_MS
  const lifetime = deps.lifetime

  const remember = (messageId: string): void => {
    if (seen.size >= VOICE_DEDUPE_CAPACITY) {
      const oldest = seen.values().next()
      if (oldest.done !== true) seen.delete(oldest.value)
    }
    seen.add(messageId)
  }

  return {
    async collect(request: VoiceNoteRequest): Promise<VoiceCollectResult> {
      if (seen.has(request.messageId)) return { outcome: 'duplicate' }
      remember(request.messageId)
      // Elapsed-time anchor for the performance diagnostic (`totalMs`): the
      // wall clock is read again only at the success log below.
      const startedAt = nowMs()
      if (aborted(lifetime)) return { outcome: 'voice-failed', reason: 'aborted' }
      if (!deps.setting().enabled) {
        await deps.ui.postSilentLine(request.threadId, deps.copy.voiceDisabled)
        return { outcome: 'voice-failed', reason: 'disabled' }
      }
      if (request.audio.length === 0) {
        await deps.ui.postSilentLine(request.threadId, deps.copy.voiceFailed)
        return { outcome: 'voice-failed', reason: 'missing' }
      }
      if (request.audio.length > 1) {
        await deps.ui.postSilentLine(request.threadId, deps.copy.voiceMultiple)
        return { outcome: 'voice-failed', reason: 'too-many' }
      }
      const note = request.audio[0]
      if (note === undefined) return { outcome: 'voice-failed', reason: 'missing' }

      const ackId = await deps.ui.postSilentLine(request.threadId, deps.copy.voiceTranscribing)
      const failed = async (reason: VoiceFailureReason, line: string): Promise<VoiceCollectResult> => {
        deps.log('discord_voice_failed', { reason })
        // No ack edit after a plugin abort: the stale ack is the accepted,
        // documented residual (no boot sweep).
        if (aborted(lifetime)) return { outcome: 'voice-failed', reason: 'aborted' }
        if (ackId === undefined) await deps.ui.postSilentLine(request.threadId, line)
        else await deps.ui.editSilentLine(request.threadId, ackId, line)
        return { outcome: 'voice-failed', reason }
      }
      const unavailable = async (
        reason: VoiceUnavailableReason,
        line: string = deps.copy.voiceUnavailable,
      ): Promise<VoiceCollectResult> => {
        deps.log('discord_voice_failed', { reason })
        if (aborted(lifetime)) return { outcome: 'voice-failed', reason: 'aborted' }
        if (ackId === undefined) await deps.ui.postSilentLine(request.threadId, line)
        else await deps.ui.editSilentLine(request.threadId, ackId, line)
        return { outcome: 'voice-unavailable', reason }
      }

      // Caps decided BEFORE any network activity.
      if (note.declaredSize > VOICE_MAX_INPUT_BYTES) return failed('too-large', deps.copy.voiceTooLarge)
      if (note.durationSecs !== undefined && note.durationSecs > VOICE_MAX_SECONDS) {
        return failed('too-long', deps.copy.voiceTooLong)
      }

      const downloaded = await deps.fetchAttachment({
        url: note.url,
        allowedMediaTypes: VOICE_MEDIA_TYPES,
        maxBytes: VOICE_MAX_INPUT_BYTES,
        declaredBytes: note.declaredSize,
        signal: combinedSignal(lifetime, VOICE_DOWNLOAD_TIMEOUT_MS),
      }).catch((): VoiceDownloadResult => ({ outcome: 'network-error' }))
      if (downloaded.outcome !== 'downloaded') {
        if (downloaded.outcome === 'too-large') return failed('too-large', deps.copy.voiceTooLarge)
        deps.log('discord_voice_download_failed', { outcome: downloaded.outcome })
        return failed('download-failed', deps.copy.voiceDownloadFailed)
      }

      const decoded = await deps.decode.decode(downloaded.body, {
        signal: combinedSignal(lifetime, VOICE_DECODE_TIMEOUT_MS),
      })
      let wav: Uint8Array
      if (decoded.outcome === 'decoded') {
        wav = decoded.wav
      } else {
        deps.log('discord_voice_decode_failed', { reason: decoded.outcome })
        if (decoded.outcome === 'too-long') return failed('too-long', deps.copy.voiceTooLong)
        if (decoded.outcome === 'unsupported-codec') return failed('unsupported-codec', deps.copy.voiceUnsupportedCodec)
        if (decoded.outcome === 'unavailable') return failed('decode-unavailable', deps.copy.voiceDecodeUnavailable)
        if (decoded.outcome === 'aborted' && lifetime?.aborted !== true) {
          return failed('timeout', deps.copy.voiceUnavailable)
        }
        if (decoded.outcome === 'aborted') return { outcome: 'voice-failed', reason: 'aborted' }
        if (decoded.outcome === 'timeout') return failed('timeout', deps.copy.voiceUnavailable)
        return failed('decode-failed', deps.copy.voiceDecodeUnavailable)
      }
      const validation = validateCanonicalWav(wav)
      if (!validation.ok) {
        if (validation.reason === 'too-long') return failed('too-long', deps.copy.voiceTooLong)
        if (validation.reason === 'too-large') return failed('too-large', deps.copy.voiceTooLarge)
        return failed('invalid-wav', deps.copy.voiceDecodeUnavailable)
      }

      const speech = deps.speech
      if (speech === undefined) return unavailable('service-absent')
      const initial = providerOf(snapshotOf(speech))
      if (initial === undefined || !initial.languages.includes(VOICE_LANGUAGE)) {
        return unavailable('provider-absent')
      }
      if (!isReady(phaseOf(initial))) {
        if (ackId !== undefined) await deps.ui.editSilentLine(request.threadId, ackId, deps.copy.voicePreparing)
        deps.log('discord_voice_preparing', {})
        try {
          speech.prepare?.(VOICE_PROVIDER_ID)
        } catch {
          return unavailable('prepare-failed')
        }
        if (!await waitForReady(speech, lifetime, prepareWaitMs, pollMs)) {
          return unavailable('prepare-failed')
        }
      }

      let spec: DshSpeechSpec
      try {
        spec = speech.resolve({ audio: wav, providerId: VOICE_PROVIDER_ID, language: VOICE_LANGUAGE })
      } catch {
        return unavailable('provider-absent')
      }
      // Pinned local English: a configured cloud provider can never receive
      // the recording (no fallback path exists).
      if (spec.provider.info.location !== 'host-local' || !spec.provider.info.languages.includes(VOICE_LANGUAGE)) {
        return unavailable('provider-absent')
      }

      let transcript: DshSpeechTranscript
      try {
        transcript = await speech.transcribe(spec, combinedSignal(lifetime, VOICE_TRANSCRIBE_TIMEOUT_MS))
      } catch (cause: unknown) {
        if (aborted(lifetime)) return { outcome: 'voice-failed', reason: 'aborted' }
        const timedOut = cause instanceof Error && cause.name === 'TimeoutError'
        return failed(timedOut ? 'timeout' : 'stt-failed', deps.copy.voiceFailed)
      }
      if (aborted(lifetime)) return { outcome: 'voice-failed', reason: 'aborted' }
      const transcriptText = transcript.text.trim()
      if (transcriptText === '') return failed('empty-transcript', deps.copy.voiceEmpty)

      // Success: edit the SAME ack message into the Heard quote (no second
      // line); if the ack never landed, post the quote once.
      const quote = neutralizeVoiceQuote(transcriptText)
      if (ackId !== undefined) await deps.ui.editSilentLine(request.threadId, ackId, deps.copy.voiceHeard(quote))
      else await deps.ui.postSilentLine(request.threadId, deps.copy.voiceHeard(quote))
      deps.log('discord_voice_transcribed', {
        audioSeconds: transcript.audioSeconds,
        inferenceSeconds: transcript.inferenceSeconds,
        totalMs: Math.max(0, nowMs() - startedAt),
        chars: transcriptText.length,
      })
      const text = request.text.trim()
      return {
        outcome: 'collected',
        prompt: text === '' ? transcriptText : `${text}\n\n${transcriptText}`,
        transcript: transcriptText,
        audioSeconds: transcript.audioSeconds,
        inferenceSeconds: transcript.inferenceSeconds,
      }
    },
  }
}
