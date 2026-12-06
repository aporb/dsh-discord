/**
 * Read-aloud orchestration (ISSUE-7 / PR 11a): the spoken-text sanitizer and
 * cap, engine selection/fallback, the per-answer at-most-once state machine,
 * the single silent multipart upload with nonce reconciliation, and the
 * truthful `unconfirmed` terminal state.
 */

import { describe, expect, it } from 'vitest'

import type { MultipartBody, RestResult, SharedRestClient } from '../src/discord/rest.js'
import { createCopy } from '../src/i18n.js'
import {
  DISCORD_SUPPRESS_NOTIFICATIONS_FLAG,
  ALLOWED_MENTIONS_NONE,
} from '../src/policy/disclosure.js'
import type { TtsSettings } from '../src/settings.js'
import {
  QWEN_TEXT_CAP,
  TTS_MAX_OGG_BYTES,
  TTS_QWEN_TIMEOUT_MS,
  createTtsService,
  effectiveTtsTextCap,
  planTtsSpeechText,
  sanitizeSpeechText,
  ttsRequestKey,
  type TtsDeliverOutcome,
  type TtsEngine,
  type TtsEngineNotice,
  type TtsSynthesisOutcome,
} from '../src/features/tts.js'

const SETTINGS: TtsSettings = {
  enabled: true,
  engine: 'say',
  voice: 'Ava (Premium)',
  lengthCap: 1200,
}

const OGG = new Uint8Array([...new TextEncoder().encode('OggS'), 0, 0, 0, 0])

type Scripted =
  | { outcome: 'completed'; body?: unknown }
  | { outcome: 'rejected'; status?: number }
  | { outcome: 'unknown' }

function toResult<T>(scripted: Scripted): RestResult<T> {
  if (scripted.outcome === 'completed') {
    return { outcome: 'completed', status: 200, body: (scripted.body ?? {}) as T }
  }
  if (scripted.outcome === 'rejected') {
    return { outcome: 'rejected', status: scripted.status ?? 400, error: { code: 'bad', message: 'rejected' } }
  }
  return { outcome: 'unknown', reason: 'network-unreachable' }
}

function createRest(script: { multipart?: Scripted[]; request?: Scripted[] } = {}) {
  const multipartCalls: Array<{ path: string; body: MultipartBody }> = []
  const requestCalls: Array<{ method: string; path: string; body?: unknown }> = []
  const client = {
    request<T>(method: string, path: string, body?: unknown): Promise<RestResult<T>> {
      requestCalls.push({ method, path, body })
      return Promise.resolve(toResult<T>(script.request?.shift() ?? { outcome: 'completed', body: {} }))
    },
    requestMultipart<T>(path: string, body: MultipartBody): Promise<RestResult<T>> {
      multipartCalls.push({ path, body })
      return Promise.resolve(toResult<T>(script.multipart?.shift() ?? { outcome: 'completed', body: { id: 'msg-1' } }))
    },
  }
  return { rest: client as unknown as SharedRestClient, multipartCalls, requestCalls }
}

function fakeEngine(
  id: 'say' | 'qwen3',
  result: TtsSynthesisOutcome | (() => Promise<TtsSynthesisOutcome>),
  notice?: TtsEngineNotice,
) {
  const calls: string[] = []
  let taken = false
  const engine: TtsEngine = {
    id,
    synthesize: (text) => {
      calls.push(text)
      return Promise.resolve(typeof result === 'function' ? result() : result)
    },
    ...(notice === undefined
      ? {}
      : {
          takeNotice: (): TtsEngineNotice | undefined => {
            if (taken) return undefined
            taken = true
            return notice
          },
        }),
  }
  return { engine, calls }
}

function build(overrides: {
  sayOutcome?: TtsSynthesisOutcome | (() => Promise<TtsSynthesisOutcome>)
  qwenOutcome?: TtsSynthesisOutcome
  multipart?: Scripted[]
  request?: Scripted[]
  findSent?: string | undefined
  signal?: AbortSignal
  sayNotice?: TtsEngineNotice
} = {}) {
  const rest = createRest({
    ...(overrides.multipart === undefined ? {} : { multipart: overrides.multipart }),
    ...(overrides.request === undefined ? {} : { request: overrides.request }),
  })
  const say = fakeEngine(
    'say',
    overrides.sayOutcome ?? { outcome: 'ok', ogg: OGG },
    overrides.sayNotice,
  )
  const qwen = fakeEngine('qwen3', overrides.qwenOutcome ?? { outcome: 'unavailable' })
  const logs: Array<{ event: string; detail?: unknown }> = []
  const findCalls: Array<{ channelId: string; nonce: string }> = []
  let nonceCounter = 0
  const service = createTtsService({
    say: say.engine,
    qwen: qwen.engine,
    rest: () => Promise.resolve(rest.rest),
    findSentByNonce: (channelId, nonce) => {
      findCalls.push({ channelId, nonce })
      return Promise.resolve(overrides.findSent)
    },
    copy: () => createCopy(),
    log: (event, detail) => { logs.push({ event, ...(detail === undefined ? {} : { detail }) }) },
    newNonce: () => `nonce-${String((nonceCounter += 1))}`,
    ...(overrides.signal === undefined ? {} : { signal: overrides.signal }),
  })
  return { service, say, qwen, rest, logs, findCalls }
}

function deliver(service: ReturnType<typeof createTtsService>, text: string, settings: TtsSettings = SETTINGS) {
  return service.deliver({ threadId: 'thread-1', answerMessageId: 'answer-1', text, settings })
}

describe('spoken-text sanitizer (TTS-9)', () => {
  it('strips fenced code blocks but speaks a placeholder for their content', () => {
    const spoken = sanitizeSpeechText('Before.\n```ts\nconst x = 1\n```\nAfter.')
    expect(spoken).not.toContain('const x')
    expect(spoken).toContain('Code omitted.')
    expect(spoken).toBe('Before. Code omitted. After.')
  })

  it('flattens markdown links to their labels and bare URLs to "link"', () => {
    expect(sanitizeSpeechText('See [the docs](https://example.com/docs) for more.'))
      .toBe('See the docs for more.')
    expect(sanitizeSpeechText('Open https://example.com/a?b=1 now.'))
      .toBe('Open link now.')
  })

  it('keeps inline code content, strips headings/lists/quotes/emphasis and HTML', () => {
    expect(sanitizeSpeechText('## Summary\n\n- use `npm test` for *everything*\n> **done**'))
      .toBe('Summary use npm test for everything done')
    expect(sanitizeSpeechText('<b>bold</b> and _under_ and ~~strike~~'))
      .toBe('bold and under and strike')
  })

  it('never speaks the interrupted marker and collapses whitespace', () => {
    const spoken = sanitizeSpeechText('Partial answer\n\n*(interrupted)*')
    expect(spoken).toBe('Partial answer')
    expect(spoken).not.toContain('interrupted')
    expect(sanitizeSpeechText('  a \n\n  b \t c  ')).toBe('a b c')
  })
})

describe('read-aloud planning', () => {
  it('plans the cap and reports truncation; empty answer never synthesizes', async () => {
    const long = 'word '.repeat(100)
    const plan = planTtsSpeechText(long, { ...SETTINGS, lengthCap: 100 })
    expect(plan.cap).toBe(100)
    expect(plan.truncated).toBe(true)
    expect(plan.text.length).toBeLessThanOrEqual(100)
    expect(plan.text).toBe(plan.text.trim())
    // The default `say` path honours `tts.lengthCap` (the qwen3 tier's own
    // smaller cap is covered by the tests below and in tts-qwen.test.ts).

    // Sanitizes to nothing => `empty`, and no engine ever sees it.
    const harness = build()
    await expect(deliver(harness.service, '```\n```')).resolves.toEqual({ outcome: 'empty' })
    expect(harness.say.calls).toHaveLength(0)
    expect(harness.rest.multipartCalls).toHaveLength(0)
  })

  it('caps qwen3 speech at 240 characters (the smaller of lengthCap and the tier cap) with the truncation notice', async () => {
    const text = 'The report is ready and the numbers look good. '.repeat(20)
    const qwenSettings: TtsSettings = { ...SETTINGS, engine: 'qwen3', lengthCap: 1200 }
    const qwenPlan = planTtsSpeechText(text, qwenSettings)
    expect(QWEN_TEXT_CAP).toBe(240)
    expect(effectiveTtsTextCap(qwenSettings)).toBe(240)
    expect(qwenPlan.cap).toBe(240)
    expect(qwenPlan.truncated).toBe(true)
    expect(qwenPlan.text.length).toBeLessThanOrEqual(240)
    // `min(lengthCap, 240)`: a smaller configured cap still wins.
    expect(planTtsSpeechText(text, { ...qwenSettings, lengthCap: 100 }).cap).toBe(100)
    expect(effectiveTtsTextCap({ ...qwenSettings, lengthCap: 100 })).toBe(100)
    // The say path is not narrowed by the qwen cap.
    expect(effectiveTtsTextCap(SETTINGS)).toBe(1200)
    const sayPlan = planTtsSpeechText(text, SETTINGS)
    expect(sayPlan.cap).toBe(1200)
    expect(sayPlan.truncated).toBe(false)

    const harness = build({ qwenOutcome: { outcome: 'ok', ogg: OGG } })
    const outcome = await deliver(harness.service, text, qwenSettings)
    expect(outcome).toEqual({ outcome: 'delivered', engine: 'qwen3', fallback: false })
    expect(harness.qwen.calls).toHaveLength(1)
    expect(harness.qwen.calls[0]?.length).toBeLessThanOrEqual(QWEN_TEXT_CAP)
    expect(harness.say.calls).toHaveLength(0)
    const payload = harness.rest.multipartCalls[0]?.body.payloadJson as { content: string }
    expect(payload.content).toContain(createCopy().ttsTruncated(QWEN_TEXT_CAP))
  })

  it('keeps the qwen cap inside its 12 s timeout at the measured warm RTF (cap/timeout/RTF invariant)', () => {
    // Speak time = chars / (chars-per-word * words-per-second); generation
    // time = speak time * RTF. The measured VoiceDesign warm RTF is ~0.46;
    // the invariant uses the pessimistic ceiling 0.5.
    const CHARS_PER_WORD = 6
    const WORDS_PER_SECOND = 2.4
    const RTF_MAX = 0.5
    const projectedMs = (QWEN_TEXT_CAP / CHARS_PER_WORD / WORDS_PER_SECOND) * RTF_MAX * 1000
    expect(QWEN_TEXT_CAP).toBe(240)
    expect(projectedMs).toBeCloseTo(8_333, 0)
    expect(projectedMs).toBeLessThan(TTS_QWEN_TIMEOUT_MS)
    // ~8.3 s projected against a 12 s timeout: at least a 3 s margin.
    expect(TTS_QWEN_TIMEOUT_MS - projectedMs).toBeGreaterThanOrEqual(3_000)
  })

  it('carries the truncation notice with the one silent attachment', async () => {
    const harness = build()
    const text = 'The report is ready and the numbers look good. '.repeat(10)
    const outcome = await deliver(harness.service, text, { ...SETTINGS, lengthCap: 100 })
    expect(outcome.outcome).toBe('delivered')
    const payload = harness.rest.multipartCalls[0]?.body.payloadJson as {
      content: string
      attachments: Array<{ id: number; description: string }>
      flags: number
      allowed_mentions: unknown
    }
    expect(payload.content).toContain(createCopy().ttsTruncated(100))
    expect(payload.content).toContain(createCopy().ttsCaption)
  })
})

describe('read-aloud delivery', () => {
  it('uses say by default and returns delivered with one silent attachment ≤ 1 MiB', async () => {
    const harness = build()
    const outcome = await deliver(harness.service, 'The deployment finished cleanly.')
    expect(outcome).toEqual({ outcome: 'delivered', engine: 'say', fallback: false })
    expect(harness.qwen.calls).toHaveLength(0)
    expect(harness.rest.multipartCalls).toHaveLength(1)
    const call = harness.rest.multipartCalls[0]
    expect(call?.path).toBe('/channels/thread-1/messages')
    const payload = call?.body.payloadJson as {
      content: string
      flags: number
      allowed_mentions: unknown
      nonce: string
      attachments: Array<{ id: number; description: string }>
    }
    expect(payload.flags).toBe(DISCORD_SUPPRESS_NOTIFICATIONS_FLAG)
    expect(payload.allowed_mentions).toEqual(ALLOWED_MENTIONS_NONE)
    expect(payload.attachments).toEqual([{ id: 0, description: createCopy().ttsAttachmentDescription }])
    expect(typeof payload.nonce).toBe('string')
    const files = call?.body.files ?? []
    expect(files).toHaveLength(1)
    expect(files[0]?.contentType).toBe('audio/ogg')
    expect(files[0]?.filename).toMatch(/^reply-[0-9a-f]{8}\.ogg$/u)
    expect((files[0]?.data as Uint8Array).byteLength).toBeLessThanOrEqual(TTS_MAX_OGG_BYTES)
  })

  it('falls back to say with one notice line when the qwen3 tier is unavailable, overruns, or returns invalid audio', async () => {
    for (const qwenOutcome of [
      { outcome: 'unavailable' } as const,
      { outcome: 'timeout' } as const,
      { outcome: 'failed' } as const,
      { outcome: 'output-invalid' } as const,
      // An engine `ok` whose bytes are not Ogg/Opus is still a Qwen failure.
      { outcome: 'ok', ogg: new Uint8Array([1, 2, 3, 4]) } as const,
    ]) {
      const harness = build({ qwenOutcome })
      const outcome = await deliver(harness.service, 'Short answer.', { ...SETTINGS, engine: 'qwen3' })
      expect(outcome).toEqual({ outcome: 'delivered', engine: 'say', fallback: true })
      expect(harness.rest.multipartCalls).toHaveLength(1)
      // Exactly one silent fallback line.
      const noticeLines = harness.rest.requestCalls.filter(call =>
        (call.body as { content?: unknown } | undefined)?.content === createCopy().ttsQwenFallback)
      expect(noticeLines).toHaveLength(1)
      expect(harness.logs.some(entry => entry.event === 'discord_tts_fallback')).toBe(true)
    }
  })

  it('deduplicates a second click in flight and after delivery (no second upload)', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const harness = build({
      sayOutcome: async () => {
        await gate
        return { outcome: 'ok', ogg: OGG }
      },
    })
    const first = deliver(harness.service, 'One answer, two clicks.')
    // Let the first click register as in flight.
    await new Promise(resolve => { setTimeout(resolve, 0) })
    await expect(deliver(harness.service, 'One answer, two clicks.')).resolves.toEqual({ outcome: 'in-flight' })
    release()
    await expect(first).resolves.toEqual({ outcome: 'delivered', engine: 'say', fallback: false })
    await expect(deliver(harness.service, 'One answer, two clicks.')).resolves.toEqual({ outcome: 'already-delivered' })
    expect(harness.rest.multipartCalls).toHaveLength(1)
  })

  it('never resends an unknown upload and reconciles it by nonce when it landed', async () => {
    const harness = build({ multipart: [{ outcome: 'unknown' }], findSent: 'msg-landed' })
    await expect(deliver(harness.service, 'This may or may not have landed.')).resolves.toEqual({
      outcome: 'delivered',
      engine: 'say',
      fallback: false,
    })
    expect(harness.rest.multipartCalls).toHaveLength(1)
    const nonce = (harness.rest.multipartCalls[0]?.body.payloadJson as { nonce: string }).nonce
    expect(harness.findCalls).toEqual([{ channelId: 'thread-1', nonce }])
    // A later click stays delivered, never a second upload.
    await expect(deliver(harness.service, 'This may or may not have landed.')).resolves.toEqual({
      outcome: 'already-delivered',
    })
    expect(harness.rest.multipartCalls).toHaveLength(1)
  })

  it('marks an unknown-and-not-found upload terminal `unconfirmed` with no retry', async () => {
    const harness = build({ multipart: [{ outcome: 'unknown' }], findSent: undefined })
    await expect(deliver(harness.service, 'Unobservable upload.')).resolves.toEqual({ outcome: 'unconfirmed' })
    // TTS-5: truthful terminal state — never "already read aloud", never resend.
    await expect(deliver(harness.service, 'Unobservable upload.')).resolves.toEqual({ outcome: 'unconfirmed' })
    expect(harness.rest.multipartCalls).toHaveLength(1)
    expect(harness.logs.some(entry => entry.event === 'discord_tts_upload_unknown')).toBe(true)
  })

  it('honors an explicit upload rejection by allowing a later retry without duplicate audio', async () => {
    const harness = build({ multipart: [{ outcome: 'rejected' }, { outcome: 'completed' }] })
    await expect(deliver(harness.service, 'Rejected once, retried once.')).resolves.toEqual({ outcome: 'failed' })
    await expect(deliver(harness.service, 'Rejected once, retried once.')).resolves.toEqual({
      outcome: 'delivered',
      engine: 'say',
      fallback: false,
    })
    // A rejected request was not applied, so exactly one audio message exists;
    // the retry is a new deliberate click, not an automatic resend.
    expect(harness.rest.multipartCalls).toHaveLength(2)
  })

  it('does not depend on fileDelivery: the service constructor never reads that setting', async () => {
    // The settings object carries an unrelated fileDelivery value; the TTS
    // path must ignore it entirely (its own gate is `tts.enabled`).
    const withFileDelivery = {
      ...SETTINGS,
      fileDelivery: { enabled: false },
    } as unknown as TtsSettings
    const harness = build()
    await expect(deliver(harness.service, 'TTS is independent of file delivery.', withFileDelivery))
      .resolves.toEqual({ outcome: 'delivered', engine: 'say', fallback: false })
    expect(harness.rest.multipartCalls).toHaveLength(1)
    // With `enabled` off (the only gate) nothing is synthesized or uploaded.
    const disabled = build()
    await expect(deliver(disabled.service, 'x', { ...SETTINGS, enabled: false })).resolves.toEqual({ outcome: 'disabled' })
    expect(disabled.say.calls).toHaveLength(0)
    expect(disabled.rest.multipartCalls).toHaveLength(0)
  })

  it('keeps logs free of answer text and paths', async () => {
    const harness = build()
    await deliver(harness.service, 'The launch code is SECRET-ANSWER-42.')
    const serialized = JSON.stringify(harness.logs)
    expect(serialized).not.toContain('SECRET-ANSWER-42')
    expect(serialized).not.toContain('/tmp')
    expect(serialized).not.toContain('speech.txt')
    expect(harness.logs.some(entry => entry.event === 'discord_tts_synthesized')).toBe(true)
    expect(harness.logs.some(entry => entry.event === 'discord_tts_uploaded')).toBe(true)
  })

  it('aborts mid-flight: no upload happens after the plugin disposes', async () => {
    const controller = new AbortController()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const harness = build({
      signal: controller.signal,
      sayOutcome: async () => {
        await gate
        return { outcome: 'ok', ogg: OGG }
      },
    })
    const pending = deliver(harness.service, 'Abort before this uploads.')
    await new Promise(resolve => { setTimeout(resolve, 0) })
    controller.abort()
    release()
    await expect(pending).resolves.toEqual({ outcome: 'failed' })
    expect(harness.rest.multipartCalls).toHaveLength(0)
    expect(harness.logs.some(entry => entry.event === 'discord_tts_aborted')).toBe(true)
    // No retry state was left behind; a new click would be a fresh attempt.
    await expect(deliver(harness.service, 'Abort before this uploads.')).resolves.toEqual({
      outcome: 'failed',
    })
    expect(harness.rest.multipartCalls).toHaveLength(0)
  })

  it('posts one actionable line when the engine reports a substituted voice', async () => {
    const harness = build({ sayNotice: { kind: 'voice-unavailable', voice: 'Samantha (Enhanced)' } })
    await expect(deliver(harness.service, 'One answer.')).resolves.toEqual({
      outcome: 'delivered',
      engine: 'say',
      fallback: false,
    })
    const contentOf = (call: { body?: unknown }): string => {
      const body = call.body as { content?: unknown } | undefined
      return typeof body?.content === 'string' ? body.content : ''
    }
    const voiceLines = harness.rest.requestCalls.filter(call => contentOf(call).includes('Samantha (Enhanced)'))
    expect(voiceLines).toHaveLength(1)
    expect(contentOf(voiceLines[0] ?? {})).toBe(createCopy().ttsVoiceUnavailable('Samantha (Enhanced)'))
    // Once per process: a second answer never repeats the warning.
    await harness.service.deliver({
      threadId: 'thread-1',
      answerMessageId: 'answer-2',
      text: 'Another answer.',
      settings: SETTINGS,
    })
    expect(harness.rest.requestCalls.filter(call => contentOf(call).includes('Samantha (Enhanced)'))).toHaveLength(1)
  })

  it('keys two answers independently (continuation message id + text hash)', async () => {
    expect(ttsRequestKey('m-1', 'same')).not.toBe(ttsRequestKey('m-2', 'same'))
    expect(ttsRequestKey('m-1', 'a')).not.toBe(ttsRequestKey('m-1', 'b'))
    const harness = build()
    await deliver(harness.service, 'First answer.')
    await harness.service.deliver({ threadId: 'thread-1', answerMessageId: 'answer-2', text: 'First answer.', settings: SETTINGS })
    expect(harness.rest.multipartCalls).toHaveLength(2)
    expect(harness.say.calls).toEqual(['First answer.', 'First answer.'])
  })
})

/** Keep the unused type import meaningful for the compiler (outcome shape). */
export type _TtsOutcome = TtsDeliverOutcome
