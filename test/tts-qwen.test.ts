/**
 * Opt-in warm Qwen3-TTS engine (ISSUE-7 / #11, PR 11b): the fixed loopback
 * contract, the model-identity health check, the request body (`opus`, never
 * `ogg`), timeout/failure mapping into the `say` fallback, and output
 * validation. No test calls a real server; the HTTP port is a fixture.
 */

import { describe, expect, it } from 'vitest'

import type { MultipartBody, RestResult, SharedRestClient } from '../src/discord/rest.js'
import { createCopy } from '../src/i18n.js'
import type { TtsSettings } from '../src/settings.js'
import {
  TTS_MAX_OGG_BYTES,
  createTtsService,
  type TtsEngine,
} from '../src/features/tts.js'
import {
  QWEN_INSTRUCT,
  QWEN_LANG_CODE,
  QWEN_MODEL,
  QWEN_MODELS_URL,
  QWEN_RESPONSE_FORMAT,
  QWEN_SERVER_URL,
  QWEN_SPEECH_URL,
  createQwenEngine,
  modelIdsFromListing,
  type QwenHttpOutcome,
  type QwenHttpPort,
  type QwenHttpRequest,
} from '../src/voice/tts-qwen.js'

const OGG = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 0, 0, 0, 0])

const QWEN_SETTINGS: TtsSettings = {
  enabled: true,
  engine: 'qwen3',
  voice: 'Ava (Premium)',
  lengthCap: 1200,
}

function encode(value: unknown): Uint8Array {
  return new TextEncoder().encode(JSON.stringify(value))
}

function modelsResponse(ids: readonly string[]): QwenHttpOutcome {
  return {
    outcome: 'response',
    status: 200,
    body: encode({ object: 'list', data: ids.map(id => ({ id, object: 'model' })) }),
  }
}

function audioResponse(body: Uint8Array = OGG): QwenHttpOutcome {
  return { outcome: 'response', status: 200, body }
}

function fakeHttp(script: {
  health?: QwenHttpOutcome
  speech?: QwenHttpOutcome
} = {}) {
  const calls: Array<{ url: string; request: QwenHttpRequest }> = []
  const port: QwenHttpPort = {
    request(url, request) {
      calls.push({ url, request })
      if (url === QWEN_MODELS_URL) {
        return Promise.resolve(script.health ?? modelsResponse([QWEN_MODEL]))
      }
      return Promise.resolve(script.speech ?? audioResponse())
    },
  }
  return { port, calls }
}

function restClient(script: { multipart?: Array<'completed' | 'unknown' | 'rejected'> } = {}) {
  const multipartCalls: Array<{ path: string; body: MultipartBody }> = []
  const requestCalls: Array<{ method: string; path: string; body?: unknown }> = []
  const client = {
    request<T>(method: string, path: string, body?: unknown): Promise<RestResult<T>> {
      requestCalls.push({ method, path, body })
      return Promise.resolve({ outcome: 'completed', status: 200, body: { id: 'notice-1' } as T })
    },
    requestMultipart<T>(path: string, body: MultipartBody): Promise<RestResult<T>> {
      multipartCalls.push({ path, body })
      const outcome = script.multipart?.shift() ?? 'completed'
      if (outcome === 'completed') {
        return Promise.resolve({ outcome: 'completed', status: 200, body: { id: 'audio-1' } as T })
      }
      if (outcome === 'unknown') {
        return Promise.resolve({ outcome: 'unknown', reason: 'network-unreachable' })
      }
      return Promise.resolve({
        outcome: 'rejected',
        status: 400,
        error: { code: 'bad', message: 'rejected' },
      })
    },
  }
  return { client: client as unknown as SharedRestClient, multipartCalls, requestCalls }
}

function buildService(qwen: TtsEngine) {
  const rest = restClient()
  const sayCalls: string[] = []
  const logs: Array<{ event: string; detail?: unknown }> = []
  const say: TtsEngine = {
    id: 'say',
    synthesize: (text) => {
      sayCalls.push(text)
      return Promise.resolve({ outcome: 'ok', ogg: OGG })
    },
  }
  let nonceCounter = 0
  const service = createTtsService({
    say,
    qwen,
    rest: () => Promise.resolve(rest.client),
    findSentByNonce: () => Promise.resolve(undefined),
    copy: () => createCopy(),
    log: (event, detail) => { logs.push({ event, ...(detail === undefined ? {} : { detail }) }) },
    newNonce: () => `nonce-${String((nonceCounter += 1))}`,
  })
  return { service, sayCalls, rest, logs }
}

describe('warm Qwen3-TTS engine (opt-in tier)', () => {
  it('posts response_format opus (never ogg) to the warm loopback server with lang_code english and the fixed instruct', async () => {
    const http = fakeHttp()
    const engine = createQwenEngine({ http: http.port })
    const outcome = await engine.synthesize('The deployment finished cleanly.')
    expect(outcome).toEqual({ outcome: 'ok', ogg: OGG })

    // The transport contract: fixed loopback only, health first, then speech.
    expect(QWEN_SERVER_URL).toBe('http://127.0.0.1:8099')
    expect(new URL(QWEN_SERVER_URL).hostname).toBe('127.0.0.1')
    expect(QWEN_MODELS_URL).toBe('http://127.0.0.1:8099/v1/models')
    expect(QWEN_SPEECH_URL).toBe('http://127.0.0.1:8099/v1/audio/speech')
    expect(http.calls.map(call => call.url)).toEqual([QWEN_MODELS_URL, QWEN_SPEECH_URL])

    const speech = http.calls[1]
    expect(speech?.request.method).toBe('POST')
    expect(speech?.request.headers?.['content-type']).toBe('application/json')
    const body = speech?.request.body ?? ''
    // The Ogg-FLAC trap: "ogg" is never sent; only "opus" is.
    expect(body).not.toContain('"ogg"')
    const parsed = JSON.parse(body) as Record<string, unknown>
    expect(parsed['model']).toBe(QWEN_MODEL)
    expect(parsed['input']).toBe('The deployment finished cleanly.')
    expect(parsed['lang_code']).toBe(QWEN_LANG_CODE)
    expect(parsed['instruct']).toBe(QWEN_INSTRUCT)
    expect(parsed['response_format']).toBe(QWEN_RESPONSE_FORMAT)
    expect(parsed['response_format']).toBe('opus')
    // No cloning surface is ever sent.
    expect(parsed).not.toHaveProperty('ref_audio')
    expect(parsed).not.toHaveProperty('ref_text')
  })

  it('health-checks /v1/models and requires the expected model identity, not just HTTP 200', async () => {
    // The expected model listed under the OpenAI-style shape: synthesizes.
    const healthy = fakeHttp()
    await expect(createQwenEngine({ http: healthy.port }).synthesize('Hello.'))
      .resolves.toEqual({ outcome: 'ok', ogg: OGG })
    expect(healthy.calls.map(call => call.url)).toEqual([QWEN_MODELS_URL, QWEN_SPEECH_URL])

    // A different model on the fixed port is a mismatch: unavailable, no speech.
    const mismatch = fakeHttp({ health: modelsResponse(['some-other-tts-model']) })
    const logs: string[] = []
    const mismatched = createQwenEngine({
      http: mismatch.port,
      log: (event) => { logs.push(event) },
    })
    await expect(mismatched.synthesize('Hello.')).resolves.toEqual({ outcome: 'unavailable' })
    expect(mismatch.calls.map(call => call.url)).toEqual([QWEN_MODELS_URL])
    expect(logs).toContain('discord_tts_qwen_unavailable')

    // Down / timeout / non-200 / malformed listing are all unavailable.
    for (const health of [
      { outcome: 'network-error' } as const,
      { outcome: 'timeout' } as const,
      { outcome: 'aborted' } as const,
      { outcome: 'response', status: 500, body: encode({ error: 'boom' }) } as const,
      { outcome: 'response', status: 200, body: new TextEncoder().encode('not json') } as const,
    ]) {
      const http = fakeHttp({ health })
      await expect(createQwenEngine({ http: http.port }).synthesize('Hello.'))
        .resolves.toEqual({ outcome: 'unavailable' })
      expect(http.calls.map(call => call.url)).toEqual([QWEN_MODELS_URL])
    }
  })

  it('times out a slow synthesis and returns timeout so the orchestrator falls back to say', async () => {
    const http = fakeHttp({ speech: { outcome: 'timeout' } })
    await expect(createQwenEngine({ http: http.port }).synthesize('Slow one.'))
      .resolves.toEqual({ outcome: 'timeout' })
    expect(http.calls.map(call => call.url)).toEqual([QWEN_MODELS_URL, QWEN_SPEECH_URL])

    // End to end: engine unavailable/timeout => say delivers + one notice line.
    for (const scenario of [
      { health: { outcome: 'network-error' } as const },
      { health: modelsResponse([QWEN_MODEL]), speech: { outcome: 'timeout' } as const },
    ]) {
      const http = fakeHttp(scenario)
      const qwen = createQwenEngine({ http: http.port })
      const harness = buildService(qwen)
      const delivered = await harness.service.deliver({
        threadId: 'thread-1',
        answerMessageId: 'answer-1',
        text: 'A short answer.',
        settings: QWEN_SETTINGS,
      })
      expect(delivered).toEqual({ outcome: 'delivered', engine: 'say', fallback: true })
      expect(harness.sayCalls).toEqual(['A short answer.'])
      expect(harness.rest.multipartCalls).toHaveLength(1)
      const noticeLines = harness.rest.requestCalls.filter(call =>
        (call.body as { content?: unknown } | undefined)?.content === createCopy().ttsQwenFallback)
      expect(noticeLines).toHaveLength(1)
      expect(harness.logs.some(entry => entry.event === 'discord_tts_fallback')).toBe(true)
    }
  })

  it('rejects a non-Ogg or oversized response as output-invalid, and a non-200 as failed', async () => {
    const nonOgg = fakeHttp({
      speech: { outcome: 'response', status: 200, body: new TextEncoder().encode('not an ogg') },
    })
    await expect(createQwenEngine({ http: nonOgg.port }).synthesize('Hello.'))
      .resolves.toEqual({ outcome: 'output-invalid' })

    const oversize = new Uint8Array(TTS_MAX_OGG_BYTES + 1)
    oversize.set(OGG.subarray(0, 4))
    const oversized = fakeHttp({
      speech: { outcome: 'response', status: 200, body: oversize },
    })
    await expect(createQwenEngine({ http: oversized.port }).synthesize('Hello.'))
      .resolves.toEqual({ outcome: 'output-invalid' })

    const rejected = fakeHttp({
      speech: { outcome: 'response', status: 502, body: encode({ error: 'bad gateway' }) },
    })
    await expect(createQwenEngine({ http: rejected.port }).synthesize('Hello.'))
      .resolves.toEqual({ outcome: 'failed' })

    const empty = fakeHttp({
      speech: { outcome: 'response', status: 200, body: new Uint8Array() },
    })
    await expect(createQwenEngine({ http: empty.port }).synthesize('Hello.'))
      .resolves.toEqual({ outcome: 'output-invalid' })
  })

  it('never fetches after the plugin disposes (abort-aware, empty text guarded)', async () => {
    const preAborted = fakeHttp()
    const controller = new AbortController()
    controller.abort()
    await expect(createQwenEngine({ http: preAborted.port, signal: controller.signal }).synthesize('Hello.'))
      .resolves.toEqual({ outcome: 'failed' })
    expect(preAborted.calls).toHaveLength(0)

    const emptyText = fakeHttp()
    await expect(createQwenEngine({ http: emptyText.port }).synthesize('   '))
      .resolves.toEqual({ outcome: 'failed' })
    expect(emptyText.calls).toHaveLength(0)
  })

  it('parses model listings tolerantly and names only the expected model as healthy', () => {
    expect(modelIdsFromListing(encode({ data: [{ id: 'a' }, { id: 'b' }] }))).toEqual(['a', 'b'])
    expect(modelIdsFromListing(encode({ models: [{ id: 'c' }, 'd'] }))).toEqual(['c', 'd'])
    expect(modelIdsFromListing(encode({ id: 'e' }))).toEqual(['e'])
    expect(modelIdsFromListing(encode(['f', { id: 'g' }]))).toEqual(['f', 'g'])
    expect(modelIdsFromListing(new TextEncoder().encode('not json'))).toEqual([])
    expect(modelIdsFromListing(encode({ data: [{ id: QWEN_MODEL }] }))).toContain(QWEN_MODEL)
  })
})
