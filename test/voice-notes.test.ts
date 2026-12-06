/**
 * Voice-note pipeline (ISSUE-6 / #10): caps before download, allowlisted
 * audio download, real decode to a canonical WAV, pinned local English
 * provider with a bounded preparation wait, transcript → prompt, and exactly
 * one visible line per note. Every failure is a value; nothing throws.
 */

import { describe, expect, it } from 'vitest'

import { createCopy } from '../src/i18n.js'
import { buildCanonicalWav, type DecodeAudioPort } from '../src/features/voice-decode.js'
import type { VoiceUiPort } from '../src/features/voice-ui.js'
import {
  VOICE_LANGUAGE,
  VOICE_MAX_INPUT_BYTES,
  VOICE_MAX_SECONDS,
  VOICE_PROVIDER_ID,
  createVoiceNotes,
  type DshSpeechToTextFace,
  type MainlineVoiceCollector,
  type VoiceNoteDeps,
} from '../src/features/voice-notes.js'

const copy = createCopy()

const AUDIO = {
  url: 'https://cdn.discordapp.com/attachments/1/2/voice.ogg',
  filename: 'voice-message.ogg',
  declaredSize: 36_000,
  contentType: 'audio/ogg',
}

/** One second of PCM16 silence → a valid canonical WAV. */
function wav(seconds = 1): Uint8Array {
  return buildCanonicalWav(new Uint8Array(seconds * 32_000))
}

interface Harness {
  collector: MainlineVoiceCollector
  deps: VoiceNoteDeps
  posts: Array<{ threadId: string; content: string }>
  edits: Array<{ threadId: string; messageId: string; content: string }>
  fetchCalls: Array<Parameters<VoiceNoteDeps['fetchAttachment']>[0]>
  transcribeCalls: Array<{ spec: Parameters<DshSpeechToTextFace['transcribe']>[0]; signal: AbortSignal }>
  prepareCalls: number[]
  logs: Array<{ event: string; detail: unknown }>
}

function harness(options: {
  enabled?: boolean
  fetchOutcome?: Awaited<ReturnType<VoiceNoteDeps['fetchAttachment']>>
  fetch?: VoiceNoteDeps['fetchAttachment']
  decode?: DecodeAudioPort
  speech?: DshSpeechToTextFace | undefined
  speechOptions?: Parameters<typeof readySpeech>[2]
  lifetime?: AbortSignal
  prepareWaitMs?: number
  pollIntervalMs?: number
  nowMs?: () => number
} = {}): Harness {
  const posts: Harness['posts'] = []
  const edits: Harness['edits'] = []
  const fetchCalls: Harness['fetchCalls'] = []
  const transcribeCalls: Harness['transcribeCalls'] = []
  const prepareCalls: number[] = []
  const logs: Harness['logs'] = []
  let postId = 100
  const ui: VoiceUiPort = {
    postSilentLine: (threadId, content) => {
      posts.push({ threadId, content })
      postId += 1
      return Promise.resolve(`msg-${String(postId)}`)
    },
    editSilentLine: (threadId, messageId, content) => {
      edits.push({ threadId, messageId, content })
      return Promise.resolve(true)
    },
  }
  const deps: VoiceNoteDeps = {
    setting: () => ({ enabled: options.enabled ?? true }),
    fetchAttachment: options.fetch ?? ((request) => {
      fetchCalls.push(request)
      return Promise.resolve(options.fetchOutcome ?? { outcome: 'downloaded', mediaType: 'audio/ogg', body: new Uint8Array([1, 2, 3]) })
    }),
    decode: options.decode ?? { decode: () => Promise.resolve({ outcome: 'decoded', wav: wav() }) },
    speech: 'speech' in options
      ? options.speech
      : readySpeech(transcribeCalls, prepareCalls, options.speechOptions ?? {}),
    ui,
    copy,
    log: (event, detail) => { logs.push({ event, detail }) },
    ...(options.lifetime === undefined ? {} : { lifetime: options.lifetime }),
    nowMs: options.nowMs ?? (() => 0),
    prepareWaitMs: options.prepareWaitMs ?? 60_000,
    pollIntervalMs: options.pollIntervalMs ?? 5,
  }
  return { collector: createVoiceNotes(deps), deps, posts, edits, fetchCalls, transcribeCalls, prepareCalls, logs }
}

/** A ready local English provider; overridable per test. */
function readySpeech(
  transcribeCalls: Harness['transcribeCalls'],
  prepareCalls: number[],
  overrides: {
    phase?: string | (() => string)
    location?: 'host-local' | 'cloud'
    languages?: string[]
    text?: string
    transcribe?: (signal: AbortSignal) => Promise<{ text: string; audioSeconds: number; inferenceSeconds: number }>
  } = {},
): DshSpeechToTextFace {
  const info = {
    id: VOICE_PROVIDER_ID,
    name: 'SenseVoice',
    location: overrides.location ?? 'host-local',
    languages: overrides.languages ?? ['auto', 'en'],
  }
  const phase = overrides.phase ?? 'ready'
  return {
    snapshot: () => ({
      providers: [{
        ...info,
        preparation: { phase: typeof phase === 'function' ? phase() : phase },
      }],
    }),
    resolve: request => ({ provider: { info }, audio: request.audio, language: request.language ?? 'en' }),
    transcribe: (spec, signal) => {
      transcribeCalls.push({ spec, signal })
      return overrides.transcribe === undefined
        ? Promise.resolve({ text: overrides.text ?? 'hello from voice', audioSeconds: 1, inferenceSeconds: 0.2 })
        : overrides.transcribe(signal)
    },
    prepare: () => { prepareCalls.push(Date.now()) },
  }
}

type WireAudio = typeof AUDIO & { durationSecs?: number }

function audioRequest(overrides: Partial<{ text: string; messageId: string; audio: WireAudio[] }> = {}) {
  return {
    messageId: overrides.messageId ?? 'msg-1',
    threadId: 'thread-1',
    audio: overrides.audio ?? [AUDIO],
    text: overrides.text ?? '',
  }
}

describe('voice-note pipeline', () => {
  it('checks the declared size and wire duration before any download', async () => {
    const tooLarge = harness({ fetchOutcome: { outcome: 'downloaded', mediaType: 'audio/ogg', body: new Uint8Array() } })
    expect(await tooLarge.collector.collect(audioRequest({
      audio: [{ ...AUDIO, declaredSize: VOICE_MAX_INPUT_BYTES + 1 }],
    }))).toEqual({ outcome: 'voice-failed', reason: 'too-large' })
    expect(tooLarge.fetchCalls).toHaveLength(0)
    expect(tooLarge.posts[0]?.content).toBe(copy.voiceTranscribing)
    expect(tooLarge.edits.at(-1)?.content).toBe(copy.voiceTooLarge)

    const tooLong = harness()
    expect(await tooLong.collector.collect(audioRequest({
      audio: [{ ...AUDIO, durationSecs: VOICE_MAX_SECONDS + 1 }],
    }))).toEqual({ outcome: 'voice-failed', reason: 'too-long' })
    expect(tooLong.fetchCalls).toHaveLength(0)
    expect(tooLong.edits.at(-1)?.content).toBe(copy.voiceTooLong)
  })

  it('downloads only allowlisted CDN audio and enforces the actual byte cap', async () => {
    const harnessed = harness({ fetchOutcome: { outcome: 'too-large' } })
    const result = await harnessed.collector.collect(audioRequest())
    expect(result).toEqual({ outcome: 'voice-failed', reason: 'too-large' })
    const call = harnessed.fetchCalls[0]
    expect(call?.url).toBe(AUDIO.url)
    expect(call?.maxBytes).toBe(VOICE_MAX_INPUT_BYTES)
    expect(call?.declaredBytes).toBe(AUDIO.declaredSize)
    expect(call?.allowedMediaTypes.has('audio/ogg')).toBe(true)
    expect(call?.allowedMediaTypes.has('image/png')).toBe(false)
    expect(harnessed.edits.at(-1)?.content).toBe(copy.voiceTooLarge)
  })

  it('validates canonical 16 kHz mono PCM16 WAV and rejects a wrong header or > 120 s', async () => {
    const badHeader = wav().slice()
    badHeader[0] = 0x58 // corrupt RIFF magic
    const invalid = harness({ decode: { decode: () => Promise.resolve({ outcome: 'decoded', wav: badHeader }) } })
    expect(await invalid.collector.collect(audioRequest())).toEqual({ outcome: 'voice-failed', reason: 'invalid-wav' })
    expect(invalid.edits.at(-1)?.content).toBe(copy.voiceDecodeUnavailable)

    const tooLongWav = harness({ decode: { decode: () => Promise.resolve({ outcome: 'decoded', wav: wav(121) }) } })
    expect(await tooLongWav.collector.collect(audioRequest())).toEqual({ outcome: 'voice-failed', reason: 'too-long' })

    const exact = harness({ decode: { decode: () => Promise.resolve({ outcome: 'decoded', wav: wav(120) }) } })
    expect((await exact.collector.collect(audioRequest())).outcome).toBe('collected')
  })

  it('refuses an unsupported codec with one actionable reason', async () => {
    const harnessed = harness({ decode: { decode: () => Promise.resolve({ outcome: 'unsupported-codec' }) } })
    expect(await harnessed.collector.collect(audioRequest())).toEqual({ outcome: 'voice-failed', reason: 'unsupported-codec' })
    expect(harnessed.edits.at(-1)?.content).toBe(copy.voiceUnsupportedCodec)
  })

  it('pins the local provider and English; refuses a cloud provider or missing language', async () => {
    const cloud = harness({ speechOptions: { location: 'cloud' } })
    expect(await cloud.collector.collect(audioRequest())).toEqual({ outcome: 'voice-unavailable', reason: 'provider-absent' })
    expect(cloud.transcribeCalls).toHaveLength(0)
    expect(cloud.edits.at(-1)?.content).toBe(copy.voiceUnavailable)

    const noEnglish = harness({ speechOptions: { languages: ['auto', 'zh'] } })
    expect(await noEnglish.collector.collect(audioRequest())).toEqual({ outcome: 'voice-unavailable', reason: 'provider-absent' })

    const absentProvider = harness({
      speech: { snapshot: () => ({ providers: [] }), resolve: () => { throw new Error('nope') }, transcribe: () => Promise.reject(new Error('nope')) },
    })
    expect(await absentProvider.collector.collect(audioRequest())).toEqual({ outcome: 'voice-unavailable', reason: 'provider-absent' })

    // The pinned provider/language are exactly what resolve() receives.
    const pinned = harness()
    await pinned.collector.collect(audioRequest())
    const spec = pinned.transcribeCalls[0]?.spec
    expect(spec?.provider.info.id).toBe(VOICE_PROVIDER_ID)
    expect(spec?.language).toBe(VOICE_LANGUAGE)
    expect(VOICE_PROVIDER_ID).toBe('sensevoice-local')
    expect(VOICE_LANGUAGE).toBe('en')
  })

  it('reports preparing/unavailable when the STT service, provider, or model is not ready', async () => {
    const absent = harness({ speech: undefined })
    expect(await absent.collector.collect(audioRequest())).toEqual({ outcome: 'voice-unavailable', reason: 'service-absent' })
    expect(absent.posts[0]?.content).toBe(copy.voiceTranscribing)
    expect(absent.edits.at(-1)?.content).toBe(copy.voiceUnavailable)

    // First-use preparation: not ready → ack becomes "preparing…", prepare is
    // called once, then the bounded wait observes ready and transcribes.
    let readiness = 'unprepared'
    const preparing = harness({
      speechOptions: { phase: () => readiness },
      prepareWaitMs: 2_000,
    })
    const pending = preparing.collector.collect(audioRequest())
    await new Promise(resolve => { setTimeout(resolve, 15) })
    readiness = 'ready'
    expect((await pending).outcome).toBe('collected')
    expect(preparing.prepareCalls).toHaveLength(1)
    expect(preparing.edits[0]?.content).toBe(copy.voicePreparing)
    expect(preparing.transcribeCalls).toHaveLength(1)

    // A failed model preparation refuses with the actionable line.
    const failed = harness({ speechOptions: { phase: 'failed' } })
    expect(await failed.collector.collect(audioRequest())).toEqual({ outcome: 'voice-unavailable', reason: 'prepare-failed' })

    // A preparation wait that never becomes ready times out (bounded).
    const timedOut = harness({ speechOptions: { phase: 'loading' }, prepareWaitMs: 20 })
    expect(await timedOut.collector.collect(audioRequest())).toEqual({ outcome: 'voice-unavailable', reason: 'prepare-failed' })
  })

  it('turns a transcript into the prompt and never passes audio bytes', async () => {
    const harnessed = harness({ speechOptions: { text: '  hello there  ' } })
    const result = await harnessed.collector.collect(audioRequest())
    expect(result).toMatchObject({ outcome: 'collected', prompt: 'hello there', transcript: 'hello there' })
    // The prompt is text only; the exact canonical WAV is what transcribe got.
    expect(result.outcome === 'collected' ? result.prompt : '').not.toContain('\u0000')
    expect(harnessed.transcribeCalls[0]?.spec.audio).toEqual(wav())
    expect(harnessed.edits.at(-1)?.content).toBe(copy.voiceHeard('hello there'))
    expect(harnessed.logs.some(entry => entry.event === 'discord_voice_transcribed')).toBe(true)
    expect(harnessed.logs.every(entry => !JSON.stringify(entry).includes('hello there'))).toBe(true)
  })

  it('composes text-first prompt content when the message also has text', async () => {
    const harnessed = harness({ speechOptions: { text: 'do the thing' } })
    const result = await harnessed.collector.collect(audioRequest({ text: 'please check this' }))
    expect(result).toMatchObject({ outcome: 'collected', prompt: 'please check this\n\ndo the thing' })
  })

  it('refuses an empty transcript without a turn', async () => {
    const harnessed = harness({ speechOptions: { text: '   ' } })
    expect(await harnessed.collector.collect(audioRequest())).toEqual({ outcome: 'voice-failed', reason: 'empty-transcript' })
    expect(harnessed.edits.at(-1)?.content).toBe(copy.voiceEmpty)
  })

  it('bounds and neutralizes the Heard quote', async () => {
    const long = `<@123456789012345678> @everyone ${'x'.repeat(900)}`
    const harnessed = harness({ speechOptions: { text: long } })
    const result = await harnessed.collector.collect(audioRequest())
    expect(result.outcome).toBe('collected')
    const line = harnessed.edits.at(-1)?.content ?? ''
    expect(line.length).toBeLessThan(760)
    expect(line).not.toContain('<@123456789012345678>')
    expect(line).not.toContain('@everyone')
    expect(line).toContain('\u200b')
  })

  it('records real elapsed milliseconds on the transcribe log (fabricated clock)', async () => {
    // totalMs must be the elapsed pipeline time, not an epoch timestamp. The
    // clock is read once at the start of the work and once at the success log.
    const ticks = [1_000, 1_250]
    const harnessed = harness({ nowMs: () => ticks.shift() ?? 1_250 })
    expect((await harnessed.collector.collect(audioRequest())).outcome).toBe('collected')
    const logged = harnessed.logs.find(entry => entry.event === 'discord_voice_transcribed')
    expect(logged?.detail).toMatchObject({ totalMs: 250 })
    expect((logged?.detail as { totalMs: number }).totalMs).toBeLessThan(60_000)
  })

  it('deduplicates a redelivered voice message (one ack, one transcript)', async () => {
    const harnessed = harness()
    const first = await harnessed.collector.collect(audioRequest())
    const second = await harnessed.collector.collect(audioRequest())
    expect(first.outcome).toBe('collected')
    expect(second).toEqual({ outcome: 'duplicate' })
    expect(harnessed.posts).toHaveLength(1)
    expect(harnessed.fetchCalls).toHaveLength(1)
    expect(harnessed.transcribeCalls).toHaveLength(1)
  })

  it('posts the disabled line and runs nothing when voiceInput is off', async () => {
    const harnessed = harness({ enabled: false })
    expect(await harnessed.collector.collect(audioRequest())).toEqual({ outcome: 'voice-failed', reason: 'disabled' })
    expect(harnessed.posts).toEqual([{ threadId: 'thread-1', content: copy.voiceDisabled }])
    expect(harnessed.fetchCalls).toHaveLength(0)
  })

  it('refuses multiple audio attachments with one line and no download', async () => {
    const harnessed = harness()
    expect(await harnessed.collector.collect(audioRequest({ audio: [AUDIO, AUDIO] })))
      .toEqual({ outcome: 'voice-failed', reason: 'too-many' })
    expect(harnessed.posts[0]?.content).toBe(copy.voiceMultiple)
    expect(harnessed.fetchCalls).toHaveLength(0)
  })

  it('publishes nothing after the plugin lifetime aborts mid-flight', async () => {
    const lifetime = new AbortController()
    const harnessed = harness({
      lifetime: lifetime.signal,
      speech: readySpeech([], [], {
        transcribe: () => new Promise((_resolve, reject) => {
          setTimeout(() => { reject(Object.assign(new Error('aborted'), { name: 'AbortError' })) }, 10)
        }),
      }),
    })
    const pending = harnessed.collector.collect(audioRequest())
    lifetime.abort()
    const result = await pending
    expect(result).toEqual({ outcome: 'voice-failed', reason: 'aborted' })
    // The pre-abort ack may remain (documented stale-ack residual), but no
    // post-abort edit or second line may be published.
    expect(harnessed.edits).toHaveLength(0)
    expect(harnessed.posts).toHaveLength(1)
  })

  it('posts exactly one failure line when the ack post itself failed', async () => {
    const posts: string[] = []
    const edits: string[] = []
    const deps = {
      setting: () => ({ enabled: true }),
      fetchAttachment: () => Promise.resolve({ outcome: 'aborted' as const }),
      decode: { decode: () => Promise.resolve({ outcome: 'failed' as const }) },
      speech: readySpeech([], []),
      ui: {
        postSilentLine: (_threadId: string, content: string) => { posts.push(content); return Promise.resolve(undefined) },
        editSilentLine: (_threadId: string, _messageId: string, content: string) => { edits.push(content); return Promise.resolve(true) },
      },
      copy,
      log: () => {},
      nowMs: () => 0,
    }
    const collector = createVoiceNotes(deps)
    expect(await collector.collect(audioRequest())).toEqual({ outcome: 'voice-failed', reason: 'download-failed' })
    // Ack post failed → exactly one failure post, no edit, no duplicate.
    expect(posts).toEqual([copy.voiceTranscribing, copy.voiceDownloadFailed])
    expect(edits).toHaveLength(0)
  })
})
