/**
 * The opt-in Qwen3-TTS VoiceDesign engine (ISSUE-7 / #11, PR 11b).
 *
 * The operator runs a warm `mlx_audio.server` on the fixed loopback address
 * below; the plugin is a thin HTTP client and never spawns or downloads
 * anything. Two requests matter:
 *
 * 1. `GET /v1/models` (1.5 s budget) is an identity check, not a liveness
 *    check: the listing must name `QWEN_MODEL`, otherwise the tier is
 *    `unavailable` and the orchestrator falls back to `say`. A stale or
 *    different server on port 8099 must never be spoken through.
 * 2. `POST /v1/audio/speech` (12 s budget) asks for `response_format:"opus"`,
 *    which returns a true Ogg/Opus stream in one round trip. `"ogg"` is the
 *    Ogg-FLAC trap and is never sent; the named test asserts the request body.
 *
 * The response must be HTTP 200, start with `OggS`, and be at most 1 MiB —
 * otherwise it is `failed`/`output-invalid` and `say` delivers instead. Every
 * failure is a value; this module never throws, and it cannot reach beyond
 * `127.0.0.1` because the base URL is a constant.
 */

import {
  TTS_MAX_OGG_BYTES,
  TTS_QWEN_TIMEOUT_MS,
  type TtsEngine,
  type TtsSynthesisOutcome,
} from '../features/tts.js'

/** The operator-provided warm server; fixed loopback, never configurable. */
export const QWEN_SERVER_URL = 'http://127.0.0.1:8099'
export const QWEN_MODELS_URL = `${QWEN_SERVER_URL}/v1/models`
export const QWEN_SPEECH_URL = `${QWEN_SERVER_URL}/v1/audio/speech`

/** The exact model the health check must find before any synthesis. */
export const QWEN_MODEL = 'mlx-community/Qwen3-TTS-12Hz-1.7B-VoiceDesign-bf16'
/** The fixed VoiceDesign instruction (never operator text, never a clone). */
export const QWEN_INSTRUCT =
  'A warm, clear adult female voice with a calm, friendly tone and natural conversational pacing.'
/** English is explicit: a wrong language tag changes prosody and duration. */
export const QWEN_LANG_CODE = 'english'
/** True Ogg/Opus in one round trip; `"ogg"` returns Ogg FLAC and must never be sent. */
export const QWEN_RESPONSE_FORMAT = 'opus'
/** Liveness/identity check budget before synthesis; a down server fails fast. */
export const QWEN_HEALTH_TIMEOUT_MS = 1_500

/** One HTTP exchange outcome (never throws; failures are values). */
export type QwenHttpOutcome =
  | { outcome: 'response'; status: number; body: Uint8Array }
  | { outcome: 'timeout' }
  | { outcome: 'aborted' }
  | { outcome: 'network-error' }

export interface QwenHttpRequest {
  method: 'GET' | 'POST'
  headers?: Record<string, string>
  body?: string
  timeoutMs: number
  signal?: AbortSignal
}

/** The injected HTTP face: tests answer with fixtures, never a real server. */
export interface QwenHttpPort {
  request(url: string, request: QwenHttpRequest): Promise<QwenHttpOutcome>
}

/**
 * The production HTTP port over the platform `fetch`. Timeout and plugin
 * abort both cancel the request; redirects are refused so a local server
 * cannot bounce the client off loopback.
 */
export function createQwenHttpPort(): QwenHttpPort {
  return {
    async request(url, request) {
      const controller = new AbortController()
      // A mutable state object keeps TypeScript from narrowing the callback
      // assignments to `false` at the catch site.
      const state = { timedOut: false, abortedByPlugin: false }
      const timer = setTimeout(() => {
        state.timedOut = true
        controller.abort()
      }, request.timeoutMs)
      timer.unref()
      const onAbort = (): void => {
        state.abortedByPlugin = true
        controller.abort()
      }
      if (request.signal?.aborted === true) {
        onAbort()
      } else {
        request.signal?.addEventListener('abort', onAbort, { once: true })
      }
      try {
        const response = await fetch(url, {
          method: request.method,
          redirect: 'error',
          ...(request.headers === undefined ? {} : { headers: request.headers }),
          ...(request.body === undefined ? {} : { body: request.body }),
          signal: controller.signal,
        })
        const body = new Uint8Array(await response.arrayBuffer())
        return { outcome: 'response', status: response.status, body }
      } catch {
        if (state.timedOut) return { outcome: 'timeout' }
        if (state.abortedByPlugin) return { outcome: 'aborted' }
        return { outcome: 'network-error' }
      } finally {
        clearTimeout(timer)
        request.signal?.removeEventListener('abort', onAbort)
      }
    },
  }
}

/**
 * Extract model ids from an OpenAI-style listing without trusting its shape:
 * `{data:[{id}]}`, `{models:[…]}`, a bare array, or a top-level `{id}`.
 * Malformed rows are ignored; the caller only needs to know whether the
 * expected id is present.
 */
export function modelIdsFromListing(body: Uint8Array): string[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(body)) as unknown
  } catch {
    return []
  }
  const ids = new Set<string>()
  const add = (value: unknown): void => {
    if (typeof value === 'string' && value !== '') ids.add(value)
    else if (typeof value === 'object' && value !== null) {
      const id = (value as Record<string, unknown>)['id']
      if (typeof id === 'string' && id !== '') ids.add(id)
    }
  }
  if (Array.isArray(parsed)) {
    for (const row of parsed) add(row)
    return [...ids]
  }
  if (typeof parsed !== 'object' || parsed === null) return []
  const record = parsed as Record<string, unknown>
  for (const key of ['data', 'models'] as const) {
    const rows = record[key]
    if (Array.isArray(rows)) {
      for (const row of rows) add(row)
    }
  }
  add(record['id'])
  return [...ids]
}

/** Why the tier is unavailable (logged; never spoken). */
export type QwenHealthFailure = 'down' | 'timeout' | 'model-mismatch'

export interface QwenEngineDeps {
  http?: QwenHttpPort
  /** Plugin-lifetime abort: cancels both requests. */
  signal?: AbortSignal
  log?: (event: string, detail?: unknown) => void
  healthTimeoutMs?: number
  synthesisTimeoutMs?: number
}

/** The Qwen engine face: the generic TTS engine, nothing else. */
export interface QwenEngine extends TtsEngine {
  readonly id: 'qwen3'
  /** One health check; exposed for startup diagnostics/tests. */
  health(): Promise<QwenHealthFailure | 'ok'>
}

function hasOggMagic(body: Uint8Array): boolean {
  return body.byteLength >= 4
    && body[0] === 0x4f // O
    && body[1] === 0x67 // g
    && body[2] === 0x67 // g
    && body[3] === 0x53 // S
}

export function createQwenEngine(deps: QwenEngineDeps = {}): QwenEngine {
  const http = deps.http ?? createQwenHttpPort()
  const log = deps.log ?? ((): void => {})
  const healthTimeoutMs = deps.healthTimeoutMs ?? QWEN_HEALTH_TIMEOUT_MS
  const synthesisTimeoutMs = deps.synthesisTimeoutMs ?? TTS_QWEN_TIMEOUT_MS

  async function checkHealth(signal: AbortSignal | undefined): Promise<QwenHealthFailure | 'ok'> {
    const result = await http.request(QWEN_MODELS_URL, {
      method: 'GET',
      timeoutMs: healthTimeoutMs,
      ...(signal === undefined ? {} : { signal }),
    })
    if (result.outcome === 'timeout') return 'timeout'
    if (result.outcome !== 'response') return 'down'
    if (result.status !== 200) return 'down'
    return modelIdsFromListing(result.body).includes(QWEN_MODEL) ? 'ok' : 'model-mismatch'
  }

  async function synthesize(text: string, signal?: AbortSignal): Promise<TtsSynthesisOutcome> {
    if (text.trim() === '') return { outcome: 'failed' }
    const effectiveSignal = signal ?? deps.signal
    if (effectiveSignal?.aborted === true) return { outcome: 'failed' }
    try {
      // Identity first: a stale/different server must never be spoken through.
      const health = await checkHealth(effectiveSignal)
      if (health !== 'ok') {
        log('discord_tts_qwen_unavailable', { reason: health })
        return { outcome: 'unavailable' }
      }
      const result = await http.request(QWEN_SPEECH_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: QWEN_MODEL,
          input: text,
          lang_code: QWEN_LANG_CODE,
          instruct: QWEN_INSTRUCT,
          // Never 'ogg': that response is Ogg FLAC, not Discord-playable Opus.
          response_format: QWEN_RESPONSE_FORMAT,
        }),
        timeoutMs: synthesisTimeoutMs,
        ...(effectiveSignal === undefined ? {} : { signal: effectiveSignal }),
      })
      if (result.outcome === 'timeout') {
        log('discord_tts_qwen_unavailable', { reason: 'synthesis-timeout' })
        return { outcome: 'timeout' }
      }
      if (result.outcome === 'aborted') return { outcome: 'failed' }
      if (result.outcome !== 'response') {
        log('discord_tts_qwen_unavailable', { reason: 'synthesis-network' })
        return { outcome: 'failed' }
      }
      if (result.status !== 200) {
        log('discord_tts_qwen_failed', { reason: `HTTP ${String(result.status)}` })
        return { outcome: 'failed' }
      }
      const ogg = result.body
      if (ogg.byteLength === 0 || ogg.byteLength > TTS_MAX_OGG_BYTES || !hasOggMagic(ogg)) {
        log('discord_tts_qwen_failed', { reason: 'output-invalid' })
        return { outcome: 'output-invalid' }
      }
      return { outcome: 'ok', ogg }
    } catch {
      // Defensive: no HTTP/fetch shape may escape as an exception.
      log('discord_tts_qwen_failed', { reason: 'unexpected' })
      return { outcome: 'failed' }
    }
  }

  return {
    id: 'qwen3',
    health: () => checkHealth(deps.signal),
    synthesize,
  }
}
