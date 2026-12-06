/**
 * Typed Discord REST adapter tests. Every request resolves to exactly one of
 * three outcomes: `completed` (Discord applied it), `rejected` (Discord
 * refused it — definitive), or `unknown` (the wire outcome could not be
 * observed, e.g. network failure or abort). The adapter never invents a
 * fourth "probably fine" state and never retries past its bound.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createRestClient,
  createSharedRestClient,
  encodeMultipartBody,
  newNonce,
  type FetchLike,
  type FetchRequest,
  type MultipartBody,
} from '../src/discord/rest.js'

type ScriptedResponse =
  | { status: number; body?: unknown; headers?: Record<string, string> }
  | 'network-error'

interface Harness {
  calls: FetchRequest[]
  script: (...responses: ScriptedResponse[]) => void
  client: ReturnType<typeof createRestClient>
}

function createHarness(overrides: Parameters<typeof createRestClient>[1] = {}): Harness {
  const calls: FetchRequest[] = []
  const queue: ScriptedResponse[] = []
  const fetchLike: FetchLike = (request) => {
    calls.push(request)
    const scripted = queue.shift()
    if (scripted === undefined) return Promise.reject(new Error('test bug: no scripted response left'))
    if (scripted === 'network-error') return Promise.reject(new TypeError('network down'))
    const { body, ...init } = scripted
    return Promise.resolve(new Response(body === undefined ? null : JSON.stringify(body), init))
  }
  const script = (...responses: ScriptedResponse[]) => { queue.push(...responses) }
  const client = createRestClient({ token: 'rest-token' }, overrides, fetchLike)
  return { calls, script, client }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('discord rest client', () => {
  it('completes a JSON request with auth and parsed body', async () => {
    const h = createHarness()
    h.script({ status: 200, body: { id: '1' } })
    const result = await h.client.request('GET', '/users/@me')
    expect(result).toEqual({ outcome: 'completed', status: 200, body: { id: '1' } })
    expect(h.calls[0]?.headers['authorization']).toBe('Bot rest-token')
    expect(h.calls[0]?.path).toBe('/users/@me')
  })

  it('maps definitive 4xx failures to a structured rejection without retry', async () => {
    const h = createHarness()
    h.script({ status: 403, body: { code: 50013, message: 'Missing Permissions' } })
    const result = await h.client.request('POST', '/channels/1/messages', { content: 'x' })
    expect(result).toEqual({
      outcome: 'rejected',
      status: 403,
      error: { code: 50013, message: 'Missing Permissions' },
    })
    expect(h.calls).toHaveLength(1)
  })

  it('honors Retry-After on 429 and succeeds on retry', async () => {
    const h = createHarness()
    h.script(
      { status: 429, headers: { 'retry-after': '1.5' }, body: { code: 0, message: 'rate limited' } },
      { status: 200, body: { id: '2' } },
    )
    let settled = false
    const pending = h.client.request('POST', '/channels/1/messages', { content: 'x' })
    void pending.then(() => { settled = true })

    await vi.advanceTimersByTimeAsync(1_499)
    expect(h.calls).toHaveLength(1)
    expect(settled).toBe(false)

    await vi.advanceTimersByTimeAsync(1)
    const result = await pending
    expect(result).toEqual({ outcome: 'completed', status: 200, body: { id: '2' } })
    expect(h.calls).toHaveLength(2)
  })

  it('treats exhausted rate-limit retries as a definitive rejection', async () => {
    const h = createHarness({ maxRetries: 2 })
    h.script(
      { status: 429, headers: { 'retry-after': '0.1' }, body: { code: 0, message: 'rate limited' } },
      { status: 429, headers: { 'retry-after': '0.1' }, body: { code: 0, message: 'rate limited' } },
      { status: 429, headers: { 'retry-after': '0.1' }, body: { code: 0, message: 'rate limited' } },
    )
    const pending = h.client.request('POST', '/channels/1/messages', {})
    const result = await vi.runAllTimersAsync().then(() => pending)
    expect(result).toMatchObject({ outcome: 'rejected', error: { code: 'rate-limited' } })
    expect(h.calls).toHaveLength(3)
  })

  it('retries transient 5xx failures with backoff and completes', async () => {
    const h = createHarness()
    h.script({ status: 502, body: { code: 0, message: 'bad gateway' } }, { status: 200, body: { id: '3' } })
    const pending = h.client.request('GET', '/users/@me')
    const result = await vi.runAllTimersAsync().then(() => pending)
    expect(result).toEqual({ outcome: 'completed', status: 200, body: { id: '3' } })
    expect(h.calls).toHaveLength(2)
  })

  it('does not auto-retry a 5xx on a non-idempotent POST — the failure is unknown immediately', async () => {
    const h = createHarness()
    h.script({ status: 502, body: { code: 0, message: 'bad gateway' } }, { status: 200, body: { id: '3' } })
    const pending = h.client.request('POST', '/channels/1/messages', { content: 'x' })
    const result = await vi.runAllTimersAsync().then(() => pending)
    // The 502 may mean the write was applied upstream; a blind retry could
    // double-deliver, so the single failure surfaces as unknown for nonce
    // reconciliation — the scripted 200 must never be fetched.
    expect(result).toEqual({ outcome: 'unknown', reason: 'network-unreachable' })
    expect(h.calls).toHaveLength(1)
  })

  it('does not auto-retry a network failure on a non-idempotent POST', async () => {
    const h = createHarness()
    h.script('network-error', { status: 200, body: { id: '3' } })
    const pending = h.client.request('POST', '/channels/1/messages', { content: 'x' })
    const result = await vi.runAllTimersAsync().then(() => pending)
    expect(result).toEqual({ outcome: 'unknown', reason: 'network-unreachable' })
    expect(h.calls).toHaveLength(1)
  })

  it('still retries exhausted 5xx for idempotent methods to unknown', async () => {
    const h = createHarness({ maxRetries: 1 })
    h.script(
      { status: 500, body: { code: 0, message: 'oops' } },
      { status: 500, body: { code: 0, message: 'oops' } },
    )
    const pending = h.client.request('GET', '/users/@me')
    const result = await vi.runAllTimersAsync().then(() => pending)
    expect(result).toEqual({ outcome: 'unknown', reason: 'network-unreachable' })
    expect(h.calls).toHaveLength(2)
  })

  it('aborts an interaction callback parked behind a long Retry-After within the ack budget', async () => {
    // Discord grants one callback per interaction inside a 3-second ack
    // deadline: a request parked behind a Retry-After sleep (or a 5xx
    // backoff) delivers an ack that can no longer matter. The client
    // enforces the budget for /interactions/ paths itself.
    vi.useRealTimers()
    try {
      const h = createHarness({ interactionAckBudgetMs: 50 })
      h.script(
        { status: 429, headers: { 'retry-after': '2' }, body: { code: 0, message: 'rate limited' } },
        { status: 429, headers: { 'retry-after': '2' }, body: { code: 0, message: 'rate limited' } },
      )
      const startedAt = Date.now()
      const pending = h.client.request('POST', '/interactions/i-1/tok/callback', { type: 6 })
      const result = await pending
      expect(result).toEqual({ outcome: 'unknown', reason: 'aborted' })
      expect(h.calls).toHaveLength(1)
      expect(Date.now() - startedAt).toBeLessThan(1_500)
    } finally {
      vi.useFakeTimers()
    }
  })

  it('reports aborted as an unknown outcome and stops retrying', async () => {
    const h = createHarness()
    const controller = new AbortController()
    h.script({ status: 429, headers: { 'retry-after': '5' }, body: { code: 0, message: 'rate limited' } })
    const pending = h.client.request('POST', '/channels/1/messages', {}, { signal: controller.signal })
    await vi.advanceTimersByTimeAsync(1)
    controller.abort()
    const result = await vi.runAllTimersAsync().then(() => pending)
    expect(result).toEqual({ outcome: 'unknown', reason: 'aborted' })
    expect(h.calls).toHaveLength(1)
  })
})

describe('per-route serialized rest', () => {
  interface Deferred {
    resolve: (response: Response) => void
    reject: (cause: unknown) => void
  }

  function createGatedHarness(options: { maxRetries?: number } = {}) {
    const calls: FetchRequest[] = []
    const gates: Deferred[] = []
    const fetchLike: FetchLike = (request) => {
      calls.push(request)
      return new Promise<Response>((resolve, reject) => { gates.push({ resolve, reject }) })
    }
    const client = createSharedRestClient({ token: 'rest-token' }, { maxRetries: 0, ...options }, fetchLike)
    const gate = (index: number): Deferred => {
      const pending = gates[index]
      if (pending === undefined) throw new Error(`test bug: gate ${String(index)} not open`)
      return pending
    }
    return {
      calls,
      gates,
      client,
      resolveGate: (index: number, response: Response) => { gate(index).resolve(response) },
      rejectGate: (index: number, cause: unknown) => { gate(index).reject(cause) },
    }
  }

  /** One macrotask: lets the bucket chain invoke the next gated fetch. */
  const tick = (): Promise<void> => new Promise(resolve => { setTimeout(resolve, 0) })

  it('serializes writes to the same route bucket', async () => {
    vi.useRealTimers()
    const h = createGatedHarness()

    const first = h.client.request('POST', '/channels/42/messages', { content: 'a' })
    const second = h.client.request('POST', '/channels/42/messages', { content: 'b' })
    await Promise.resolve()
    expect(h.calls).toHaveLength(1)

    h.resolveGate(0, new Response(JSON.stringify({ id: 'm1' }), { status: 200 }))
    const firstResult = await first
    expect(firstResult).toMatchObject({ outcome: 'completed' })

    // The second write only reaches the wire after the first settles.
    await Promise.resolve()
    expect(h.calls).toHaveLength(2)
    h.resolveGate(1, new Response(JSON.stringify({ id: 'm2' }), { status: 200 }))
    expect(await second).toMatchObject({ outcome: 'completed' })
  })

  it('lets different route buckets proceed concurrently', async () => {
    vi.useRealTimers()
    const h = createGatedHarness()

    const channels = h.client.request('POST', '/channels/42/messages', {})
    const guilds = h.client.request('GET', '/guilds/77/channels')
    await Promise.resolve()
    expect(h.calls).toHaveLength(2)

    h.resolveGate(1, new Response('[]', { status: 200 }))
    h.resolveGate(0, new Response(JSON.stringify({ id: 'm1' }), { status: 200 }))
    expect(await guilds).toMatchObject({ outcome: 'completed' })
    expect(await channels).toMatchObject({ outcome: 'completed' })
  })

  it('buckets by major parameter, not full path', async () => {
    vi.useRealTimers()
    const h = createGatedHarness()

    const send = h.client.request('POST', '/channels/42/messages', {})
    const edit = h.client.request('PATCH', '/channels/42/messages/99', {})
    const typing = h.client.request('POST', '/channels/42/typing', {})
    await Promise.resolve()
    expect(h.calls).toHaveLength(1)

    h.resolveGate(0, new Response(JSON.stringify({}), { status: 200 }))
    await send
    await tick()
    h.resolveGate(1, new Response(JSON.stringify({}), { status: 200 }))
    await edit
    await tick()
    h.resolveGate(2, new Response(JSON.stringify({}), { status: 200 }))
    await typing
    expect(h.calls).toHaveLength(3)
  })

  it('keeps draining the bucket after a failed request', async () => {
    vi.useRealTimers()
    const h = createGatedHarness()

    const failing = h.client.request('POST', '/channels/42/messages', {})
    const following = h.client.request('POST', '/channels/42/messages', {})
    await tick()
    h.rejectGate(0, new TypeError('network down'))
    await expect(failing).resolves.toMatchObject({ outcome: 'unknown' })

    await tick()
    expect(h.calls).toHaveLength(2)
    h.resolveGate(1, new Response(JSON.stringify({ id: 'm2' }), { status: 200 }))
    await expect(following).resolves.toMatchObject({ outcome: 'completed' })
  })
})

describe('newNonce (16.38)', () => {
  it('stays within Discord\'s 25-character wire limit', () => {
    for (let i = 0; i < 100; i += 1) {
      const nonce = newNonce()
      expect(nonce.length).toBeLessThanOrEqual(25)
      expect(nonce).toMatch(/^[0-9a-f]+$/)
    }
  })

  it('is unique across practical draws', () => {
    const seen = new Set(Array.from({ length: 1_000 }, () => newNonce()))
    expect(seen.size).toBe(1_000)
  })
})

describe('multipart uploads (ISSUE-2)', () => {
  const MULTIPART_BODY: MultipartBody = {
    payloadJson: {
      content: '📎 1 file',
      flags: 1 << 12,
      allowed_mentions: { parse: [] },
      attachments: [{ id: 0 }],
    },
    files: [{ filename: 'report.txt', contentType: 'text/plain', data: new TextEncoder().encode('file-bytes') }],
  }

  it('encodes a multipart message with payload_json and files[n] parts', () => {
    const encoded = encodeMultipartBody(MULTIPART_BODY, 'TESTBOUNDARY')
    expect(encoded.contentType).toBe('multipart/form-data; boundary=TESTBOUNDARY')
    const text = new TextDecoder().decode(encoded.bytes)
    expect(text.startsWith('--TESTBOUNDARY\r\n')).toBe(true)
    // payload_json first, then files[n] with the sanitized filename + bytes.
    expect(text).toContain('name="payload_json"')
    expect(text).toContain('Content-Type: application/json')
    expect(text.indexOf('name="payload_json"')).toBeLessThan(text.indexOf('name="files[0]"'))
    expect(text).toContain('name="files[0]"; filename="report.txt"')
    expect(text).toContain('Content-Type: text/plain')
    expect(text).toContain('file-bytes')
    expect(text.endsWith('--TESTBOUNDARY--\r\n')).toBe(true)
    // The JSON part is real JSON, not a stringified string.
    const payloadStart = text.indexOf('name="payload_json"')
    const json = text.slice(text.indexOf('\r\n\r\n', payloadStart) + 4, text.indexOf('\r\n--TESTBOUNDARY', payloadStart))
    expect(JSON.parse(json)).toMatchObject({ flags: 1 << 12, attachments: [{ id: 0 }] })
  })

  it('escapes multipart filenames so a declared name cannot forge headers', () => {
    const encoded = encodeMultipartBody({
      payloadJson: {},
      files: [{
        filename: '../dir/ev"il\r\nX-Injected: 1.txt',
        contentType: 'text/plain',
        data: new Uint8Array(0),
      }],
    }, 'B')
    const text = new TextDecoder().decode(encoded.bytes)
    expect(text).toContain('filename="ev\'ilX-Injected: 1.txt"')
    expect(text).not.toContain('X-Injected: 1\r\n')
    expect(text).not.toContain('../dir/')
  })

  it('sends a multipart POST through the fetch adapter with the boundary header', async () => {
    const h = createHarness()
    h.script({ status: 200, body: { id: 'm1' } })
    const result = await h.client.requestMultipart('/channels/42/messages', MULTIPART_BODY)
    expect(result).toEqual({ outcome: 'completed', status: 200, body: { id: 'm1' } })
    expect(h.calls).toHaveLength(1)
    const call = h.calls[0]
    expect(call?.method).toBe('POST')
    expect(call?.path).toBe('/channels/42/messages')
    expect(call?.headers['authorization']).toBe('Bot rest-token')
    const contentType = call?.headers['content-type'] ?? ''
    expect(contentType).toMatch(/^multipart\/form-data; boundary=/)
    expect(call?.body).toBeInstanceOf(Uint8Array)
    const text = new TextDecoder().decode(call?.body as Uint8Array)
    expect(text).toContain('name="payload_json"')
    expect(text).toContain('name="files[0]"; filename="report.txt"')
    expect(text).toContain('file-bytes')
  })

  it('maps a multipart POST 5xx/network failure to unknown without retry', async () => {
    const serverError = createHarness()
    serverError.script({ status: 502, body: { code: 0, message: 'bad gateway' } }, { status: 200, body: { id: 'm1' } })
    const pending = serverError.client.requestMultipart('/channels/42/messages', MULTIPART_BODY)
    const result = await vi.runAllTimersAsync().then(() => pending)
    // A 5xx may mean Discord applied the upload; a blind retry could upload
    // the same files twice, so the single failure surfaces as unknown.
    expect(result).toEqual({ outcome: 'unknown', reason: 'network-unreachable' })
    expect(serverError.calls).toHaveLength(1)

    const network = createHarness()
    network.script('network-error', { status: 200, body: { id: 'm1' } })
    const networkPending = network.client.requestMultipart('/channels/42/messages', MULTIPART_BODY)
    const networkResult = await vi.runAllTimersAsync().then(() => networkPending)
    expect(networkResult).toEqual({ outcome: 'unknown', reason: 'network-unreachable' })
    expect(network.calls).toHaveLength(1)
  })

  it('serializes multipart uploads in the channel bucket with other writes', async () => {
    vi.useRealTimers()
    try {
      const calls: FetchRequest[] = []
      const gates: Array<{ resolve: (response: Response) => void }> = []
      const fetchLike: FetchLike = (request) => {
        calls.push(request)
        return new Promise<Response>((resolve) => { gates.push({ resolve }) })
      }
      const client = createSharedRestClient({ token: 'rest-token' }, { maxRetries: 0 }, fetchLike)

      const upload = client.requestMultipart('/channels/42/messages', MULTIPART_BODY)
      const edit = client.request('PATCH', '/channels/42/messages/9', { content: 'x' })
      await Promise.resolve()
      // Same major parameter (channels/42): the edit waits behind the upload.
      expect(calls).toHaveLength(1)
      expect(calls[0]?.headers['content-type']).toMatch(/^multipart\/form-data; boundary=/)

      gates[0]?.resolve(new Response(JSON.stringify({ id: 'm1' }), { status: 200 }))
      expect(await upload).toMatchObject({ outcome: 'completed' })
      await new Promise(resolve => { setTimeout(resolve, 0) })
      expect(calls).toHaveLength(2)
      gates[1]?.resolve(new Response(JSON.stringify({}), { status: 200 }))
      expect(await edit).toMatchObject({ outcome: 'completed' })
    } finally {
      vi.useFakeTimers()
    }
  })
})
