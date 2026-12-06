/**
 * The typed Discord REST adapter. Every request resolves to exactly one of
 * three outcomes — `completed`, `rejected`, or `unknown` — because cross-system
 * delivery is never provably once: a refused request (4xx, exhausted 429) is
 * definitive, while an unobservable outcome (network failure, abort, 5xx)
 * may or may not have been applied and must be reconciled, never blindly
 * retried by callers. That holds inside the adapter too: transient failures
 * are auto-retried only for idempotent methods (GET/PUT/DELETE/PATCH); a
 * POST that hits 5xx or the network fails returns `unknown` on the first
 * failure — the retry decision belongs to the caller's nonce
 * reconciliation, because a re-sent POST whose first attempt landed would
 * double-deliver with no error to show for it.
 */

import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'

export type RestMethod = 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE'

/** The untyped wire face injected for testability (fetch-shaped). */
export interface FetchRequest {
  readonly method: RestMethod
  readonly url: string
  readonly path: string
  readonly headers: Record<string, string>
  /** JSON text or already-encoded multipart bytes. */
  readonly body?: string | Uint8Array
  readonly signal?: AbortSignal
}

export type FetchLike = (request: FetchRequest) => Promise<Response>

/** Discord's structured error body (subset the adapter reasons about). */
export interface DiscordError {
  code: number | string
  message: string
  /** Discord's field-level validation detail (50035), when present. */
  errors?: unknown
}

export type RestResult<T> =
  | { outcome: 'completed'; status: number; body: T }
  | { outcome: 'rejected'; status: number; error: DiscordError }
  | { outcome: 'unknown'; reason: 'network-unreachable' | 'aborted' }

export interface RestClientConfig {
  token: string
  /** REST base; production points at https://discord.com/api/v10. */
  apiBase?: string
}

export interface RestClientOptions {
  /** Extra attempts after the first; each 429/5xx retry consumes one. */
  maxRetries?: number
  /** Base delay for 5xx backoff (doubles per attempt). */
  backoffBaseMs?: number
  /** Cap for any single wait, so a hostile Retry-After cannot stall the adapter. */
  maxDelayMs?: number
  /**
   * Ack budget applied automatically to `/interactions/` callback paths:
   * Discord grants one callback per interaction inside a 3-second deadline,
   * so a request parked behind a Retry-After sleep (or a 5xx backoff)
   * would deliver an ack that can no longer matter — the budget aborts it
   * to unknown early instead. 0 disables the budget.
   */
  interactionAckBudgetMs?: number
}

const DEFAULT_API_BASE = 'https://discord.com/api/v10'
const DEFAULT_MAX_RETRIES = 3
const DEFAULT_BACKOFF_BASE_MS = 1_000
const DEFAULT_MAX_DELAY_MS = 30_000
/** Discord's interaction ack deadline is 3s; leave margin for the call itself. */
const DEFAULT_INTERACTION_ACK_BUDGET_MS = 2_500

/** One file part of a multipart upload (Discord's `files[n]` form part). */
export interface MultipartFilePart {
  readonly filename: string
  readonly contentType: string
  readonly data: Uint8Array
}

/** The wire shape of one message create with attachments. */
export interface MultipartBody {
  /** Discord's `payload_json` form field (content, flags, attachments...). */
  readonly payloadJson: unknown
  readonly files: ReadonlyArray<MultipartFilePart>
}

export interface EncodedMultipart {
  readonly bytes: Uint8Array
  /** `multipart/form-data; boundary=<boundary>` for the request header. */
  readonly contentType: string
}

/**
 * Escape a filename for a `Content-Disposition` header: basename only,
 * quotes neutralized, CR/LF stripped (header injection), length bounded.
 */
function escapeMultipartFilename(filename: string): string {
  return basename(filename)
    .replaceAll('"', "'")
    .replaceAll('\r', '')
    .replaceAll('\n', '')
    .replaceAll('\u0000', '')
    .slice(0, 100)
}

/**
 * Deterministic multipart/form-data encoder for one message create. The
 * boundary is random by default; tests pass one to pin the wire bytes.
 * Discord wants `payload_json` first and the attachments as `files[n]`, in
 * the same order as the payload's `attachments` ids.
 */
export function encodeMultipartBody(body: MultipartBody, boundary: string = randomUUID()): EncodedMultipart {
  const encoder = new TextEncoder()
  const chunks: Uint8Array[] = []
  const pushText = (text: string): void => { chunks.push(encoder.encode(text)) }

  pushText(`--${boundary}\r\n`)
  pushText('Content-Disposition: form-data; name="payload_json"\r\n')
  pushText('Content-Type: application/json\r\n\r\n')
  pushText(JSON.stringify(body.payloadJson))
  pushText('\r\n')
  body.files.forEach((file, index) => {
    pushText(`--${boundary}\r\n`)
    pushText(`Content-Disposition: form-data; name="files[${String(index)}]"; filename="${escapeMultipartFilename(file.filename)}"\r\n`)
    pushText(`Content-Type: ${file.contentType}\r\n\r\n`)
    chunks.push(file.data)
    pushText('\r\n')
  })
  pushText(`--${boundary}--\r\n`)

  const total = chunks.reduce((size, chunk) => size + chunk.byteLength, 0)
  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return { bytes, contentType: `multipart/form-data; boundary=${boundary}` }
}

const sleep = (ms: number): Promise<void> => {
  return new Promise(resolve => { setTimeout(resolve, ms) })
}

/** sleep() that also wakes when the signal aborts, so a deadline can cut a pending Retry-After wait. */
function sleepAbortable(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal === undefined) return sleep(ms)
  return new Promise<void>(resolve => {
    const done = (): void => {
      signal.removeEventListener('abort', done)
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
  })
}

function parseDelayMs(response: Response, fallbackMs: number, capMs: number): number {
  const header = response.headers.get('retry-after')
  const seconds = header === null ? Number.NaN : Number.parseFloat(header)
  if (!Number.isFinite(seconds) || seconds < 0) return fallbackMs
  return Math.min(seconds * 1_000, capMs)
}

function readError(body: unknown): DiscordError {
  if (typeof body === 'object' && body !== null) {
    const record = body as Record<string, unknown>
    const code = record['code']
    const message = record['message']
    if ((typeof code === 'number' || typeof code === 'string') && typeof message === 'string') {
      // Discord's 50035 answers carry the offending field paths under
      // `errors`; without them a rejected form body is undiagnosable.
      const errors = record['errors']
      return errors === undefined ? { code, message } : { code, message, errors }
    }
  }
  return { code: 'unknown-discord-error', message: 'unparseable error body' }
}

/** A prepared request body: JSON text or encoded multipart bytes. */
interface PreparedBody {
  readonly headers: Record<string, string>
  readonly body?: string | Uint8Array
}

export function createRestClient(
  config: RestClientConfig,
  options: RestClientOptions = {},
  fetchLike?: FetchLike,
): {
  request<T>(method: RestMethod, path: string, body?: unknown, init?: { signal?: AbortSignal }): Promise<RestResult<T>>
  requestMultipart<T>(path: string, body: MultipartBody, init?: { signal?: AbortSignal }): Promise<RestResult<T>>
} {
  const apiBase = config.apiBase ?? DEFAULT_API_BASE
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES
  const backoffBaseMs = options.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS
  const maxDelayMs = options.maxDelayMs ?? DEFAULT_MAX_DELAY_MS
  const interactionAckBudgetMs = options.interactionAckBudgetMs ?? DEFAULT_INTERACTION_ACK_BUDGET_MS
  const doFetch: FetchLike = fetchLike ?? (async (request) => {
    const init: RequestInit = { method: request.method, headers: request.headers }
    // RequestInit.body accepts a BufferSource; wrap the multipart view (its
    // ArrayBufferLike parameterization is wider than DOM's BodyInit).
    if (request.body !== undefined) init.body = typeof request.body === 'string' ? request.body : Buffer.from(request.body)
    if (request.signal !== undefined) init.signal = request.signal
    return fetch(request.url, init)
  })

  type AttemptOutcome<T> =
    | RestResult<T>
    | { retry: '429'; delayMs: number }
    | { retry: '5xx' }
    | { retry: 'network' }

  async function attempt<T>(request: FetchRequest): Promise<AttemptOutcome<T>> {
    try {
      const response = await doFetch(request)
      const text = await response.text()
      let body: unknown
      try {
        body = text === '' ? undefined : JSON.parse(text)
      } catch {
        body = text
      }
      if (response.ok) {
        return { outcome: 'completed', status: response.status, body: body as T }
      }
      const error = readError(body)
      if (response.status === 429) {
        // Discord did not apply the request; honor its Retry-After (bounded).
        return { retry: '429', delayMs: parseDelayMs(response, backoffBaseMs, maxDelayMs) }
      }
      if (response.status >= 500) {
        return { retry: '5xx' }
      }
      return { outcome: 'rejected', status: response.status, error }
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') {
        return { outcome: 'unknown', reason: 'aborted' }
      }
      return { retry: 'network' }
    }
  }

  /**
   * The one retry loop every request kind shares: auth headers, 429/5xx/
   * network mapping, the interaction ack budget, and the POST-unknown rule
   * are identical for JSON and multipart bodies.
   */
  async function perform<T>(
    method: RestMethod,
    path: string,
    prepared: PreparedBody,
    init?: { signal?: AbortSignal },
  ): Promise<RestResult<T>> {
    // Interaction callbacks are deadline-bound: fold the ack budget into
    // the effective signal so the retry loop's checks, the in-flight
    // fetch, AND the Retry-After sleeps all honor it.
    let signal = init?.signal
    if (interactionAckBudgetMs > 0 && path.startsWith('/interactions/')) {
      signal = signal === undefined
        ? AbortSignal.timeout(interactionAckBudgetMs)
        : AbortSignal.any([signal, AbortSignal.timeout(interactionAckBudgetMs)])
    }
    for (let attemptNo = 0; attemptNo <= maxRetries; attemptNo += 1) {
      if (signal?.aborted === true) {
        return { outcome: 'unknown', reason: 'aborted' }
      }
      const fetchRequest: FetchRequest = {
        method,
        url: `${apiBase}${path}`,
        path,
        headers: prepared.headers,
        ...(prepared.body === undefined ? {} : { body: prepared.body }),
        ...(signal === undefined ? {} : { signal }),
      }
      const outcome = await attempt<T>(fetchRequest)
      if ('retry' in outcome) {
        const isFinalAttempt = attemptNo === maxRetries
        if (outcome.retry === '429') {
          // A 429 on the last attempt is a definitive rejection, not unknown:
          // Discord answered and refused, so the request was never applied.
          if (isFinalAttempt) {
            return { outcome: 'rejected', status: 429, error: { code: 'rate-limited', message: 'rate limit retries exhausted' } }
          }
          await sleepAbortable(outcome.delayMs, signal)
          continue
        }
        // A 5xx or network failure may mean the request was already applied
        // upstream. Auto-retrying a non-idempotent POST could then deliver
        // the message twice and the retry's 200 would mask it — so POST
        // surfaces unknown immediately and the caller's nonce reconciliation
        // decides; only idempotent methods ride the bounded retry loop.
        if (method !== 'GET' && method !== 'PUT' && method !== 'DELETE' && method !== 'PATCH') {
          return { outcome: 'unknown', reason: 'network-unreachable' }
        }
        if (isFinalAttempt) {
          return { outcome: 'unknown', reason: 'network-unreachable' }
        }
        await sleepAbortable(Math.min(backoffBaseMs * 2 ** attemptNo, maxDelayMs), signal)
        continue
      }
      return outcome
    }
    return { outcome: 'unknown', reason: 'network-unreachable' }
  }

  async function request<T>(
    method: RestMethod,
    path: string,
    body?: unknown,
    init?: { signal?: AbortSignal },
  ): Promise<RestResult<T>> {
    return perform<T>(method, path, {
      headers: {
        'authorization': `Bot ${config.token}`,
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }, init)
  }

  /**
   * Multipart message create (present()-file delivery, ISSUE-2). The body is
   * encoded here and rides the same `perform` loop as JSON: POST stays
   * at-most-once (5xx/network -> unknown, no resend), 429 retries are
   * bounded, and the route bucket is applied by the shared client.
   */
  async function requestMultipart<T>(
    path: string,
    body: MultipartBody,
    init?: { signal?: AbortSignal },
  ): Promise<RestResult<T>> {
    const encoded = encodeMultipartBody(body)
    return perform<T>('POST', path, {
      headers: {
        'authorization': `Bot ${config.token}`,
        'content-type': encoded.contentType,
      },
      body: encoded.bytes,
    }, init)
  }

  return { request, requestMultipart }
}

/**
 * The route bucket a request counts against (discord-transport spec,
 * "Rate-limit-aware delivery"): the first two path segments carry Discord's
 * major parameters — `channels/:id`, `guilds/:id`, `webhooks/:id` — so every
 * write into one channel shares one bucket and serializes behind it.
 */
/**
 * A fresh Discord message nonce: reconciliation identity for an
 * unobservable send (rest.ts contract). Discord validates the wire field at
 * **25 characters max** — a 36-char UUID is a 50035 Invalid Form Body on
 * every send (task 16.38) — so the id is the UUID's 25 hex digits.
 */
export function newNonce(): string {
  return randomUUID().replaceAll('-', '').slice(0, 25)
}

export function routeBucketOf(path: string): string {
  const segments = path.split('/').filter(segment => segment.length > 0)
  return segments.slice(0, 2).join('/')
}

export interface SharedRestClient {
  request<T>(method: RestMethod, path: string, body?: unknown, init?: { signal?: AbortSignal }): Promise<RestResult<T>>
  requestMultipart<T>(path: string, body: MultipartBody, init?: { signal?: AbortSignal }): Promise<RestResult<T>>
}

/**
 * A process-wide REST client whose requests serialize per route bucket.
 * Composition creates ONE shared instance (instead of a client per
 * interaction) so concurrent sends, edits, and typing refreshes into the
 * same channel never race the bucket's rate budget; distinct buckets run
 * concurrently. Retries and outcome mapping stay the underlying client's.
 */
export function createSharedRestClient(
  config: RestClientConfig,
  options: RestClientOptions = {},
  fetchLike?: FetchLike,
): SharedRestClient {
  const client = createRestClient(config, options, fetchLike)
  const chains = new Map<string, Promise<unknown>>()

  /** Queue one request behind its route bucket; the chain never rejects. */
  function enqueue<T>(bucket: string, run: () => Promise<T>): Promise<T> {
    const tail = chains.get(bucket) ?? Promise.resolve()
    const queued = tail.then(run)
    // A failed request must not wedge or discard the requests behind it.
    chains.set(bucket, queued.then(() => undefined, () => undefined))
    return queued
  }

  return {
    request<T>(method: RestMethod, path: string, body?: unknown, init?: { signal?: AbortSignal }) {
      return enqueue(routeBucketOf(path), () => client.request<T>(method, path, body, init))
    },
    /**
     * Multipart uploads count against the same `channels/:id` bucket as the
     * renderer's sends/edits: a present() attachment message can never race
     * an answer edit into the channel's rate budget (RT-18).
     */
    requestMultipart<T>(path: string, body: MultipartBody, init?: { signal?: AbortSignal }) {
      return enqueue(routeBucketOf(path), () => client.requestMultipart<T>(path, body, init))
    },
  }
}
