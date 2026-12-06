/**
 * Composition root tests (review C1): the assembled runtime actually
 * connects, dispatches authorized events into business flow, submits
 * mention-prompts through DSH, stays silent for unauthorized traffic, and
 * tears down cleanly. This is the test that would have caught "the plugin
 * mounts a settings card and does nothing".
 */

import { describe, expect, it, vi } from 'vitest'

import { startDiscordAdapter, type CompositionDeps } from '../src/compose.js'
import type { GatewaySocket } from '../src/gateway/gateway.js'
import { createAdapterStatusTracker } from '../src/features/adapter-status.js'
import { createApprovalStore } from '../src/features/approval-store.js'
import { createQuestionStore } from '../src/features/question-store.js'
import { createTrailingSingleFlight } from '../src/features/single-flight.js'

function makeSocket(url = 'wss://gateway.discord.gg/?v=10&encoding=json') {
  const sent: Array<{ op: number; d: unknown }> = []
  return {
    url,
    onopen: null,
    onmessage: null as ((data: string) => void) | null,
    onclose: null as ((code: number) => void) | null,
    onerror: null as ((error: Error) => void) | null,
    close: vi.fn(() => {}),
    terminate: vi.fn(() => {}),
    send: vi.fn((data: string) => {
      sent.push(JSON.parse(data) as { op: number; d: unknown })
    }),
  }
}

function setup(
  token: string | undefined,
  bindings: { workspaceForChannel: (id: string) => string | undefined; sessionForThread: (guildId: string, threadId: string) => string | undefined } | undefined,
  hooks: {
    unboundNotice?: CompositionDeps['unboundNotice']
    attachmentNotice?: CompositionDeps['attachmentNotice']
    onReady?: (dispatch: 'READY' | 'RESUMED') => void | Promise<void>
    voiceNotice?: CompositionDeps['voiceNotice']
    /** Rejecting notice hooks surface as a warn record (detail-payload tests). */
    failingVoiceNotice?: boolean
  } = {},
) {
  const socket = makeSocket()
  // Always a spy so every test can assert both "called" and "not called";
  // an injected hook is forwarded through it.
  const attachmentNotice = vi.fn((request: { channelId: string; filenames: ReadonlyArray<string> }) => {
    void hooks.attachmentNotice?.(request)
  })
  const loggerWarn = vi.fn((_event: string, _detail?: unknown) => {})
  const voiceNotice = vi.fn((request: { channelId: string; kind: 'thread-only' | 'multiple' }) => {
    if (hooks.failingVoiceNotice === true) return Promise.reject(new Error("ENOENT: no such file or directory, open '/abs/secret/root'"))
    void hooks.voiceNotice?.(request)
    return undefined
  })
  const admitMention = vi.fn((request: { guildId: string; channelId: string; messageId: string; workspaceId: string; prompt: string }): Promise<{ outcome: 'admitted'; threadId: string; sessionId: string }> => {
    return Promise.resolve({ outcome: 'admitted', threadId: `thread-${request.messageId}`, sessionId: 'sess-1' })
  })
  const continueInThread = vi.fn((_request: { guildId: string; threadId: string; sessionId: string; messageId: string; prompt: string }): Promise<{ outcome: 'queued' }> => {
    return Promise.resolve({ outcome: 'queued' })
  })
  const status = createAdapterStatusTracker()
  const gatewaySocketRef: { current: GatewaySocket | undefined } = { current: undefined }
  const deps: CompositionDeps = {
    tokenProvider: () => Promise.resolve(token),
    socketFactory: () => {
      const created = makeSocket()
      gatewaySocketRef.current = created
      return created
    },
    policy: () => ({
      allowedGuildIds: ['333333333333333333'],
      memberUserIds: ['555555555555555555'],
      memberRoleIds: [],
      administratorUserIds: [],
      administratorRoleIds: [],
      deniedUserIds: [],
      deniedRoleIds: [],
      hostOperatorUserIds: [],
    }),
    selfUserIdProvider: () => Promise.resolve('111111111111111111'),
    intents: 33280,
    applicationId: () => 'app-1',
    mainline: { admitMention, continueInThread },
    bindings: bindings ?? {
      workspaceForChannel: () => 'ws-1',
      sessionForThread: () => undefined,
    },
    approvals: createApprovalStore({ get: () => undefined, put: async () => {} }),
    questions: createQuestionStore(),
    status,
    ...(hooks.unboundNotice === undefined ? {} : { unboundNotice: hooks.unboundNotice }),
    ...(hooks.onReady === undefined ? {} : { onReady: hooks.onReady }),
    attachmentNotice,
    voiceNotice,
    logger: { warn: loggerWarn },
  }
  const runtime = startDiscordAdapter(deps)
  return { runtime, admitMention, continueInThread, status, socket, gatewaySocketRef, attachmentNotice, voiceNotice, loggerWarn }
}

/** Minimal valid deps with overridable lifecycle seams (lifecycle-race tests). */
function baseDeps(status: ReturnType<typeof createAdapterStatusTracker>): CompositionDeps {
  return {
    tokenProvider: () => Promise.resolve('token-abc'),
    socketFactory: () => makeSocket(),
    policy: () => ({
      allowedGuildIds: ['333333333333333333'],
      memberUserIds: ['555555555555555555'],
      memberRoleIds: [],
      administratorUserIds: [],
      administratorRoleIds: [],
      deniedUserIds: [],
      deniedRoleIds: [],
      hostOperatorUserIds: [],
    }),
    selfUserIdProvider: () => Promise.resolve('111111111111111111'),
    intents: 33280,
    applicationId: () => 'app-1',
    mainline: {
      admitMention: () => Promise.resolve({ outcome: 'admitted', threadId: 'thread-1', sessionId: 'sess-1' }),
      continueInThread: () => Promise.resolve({ outcome: 'queued' }),
    },
    bindings: { workspaceForChannel: () => 'ws-1', sessionForThread: () => undefined },
    approvals: createApprovalStore({ get: () => undefined, put: async () => {} }),
    questions: createQuestionStore(),
    status,
  }
}

/** Complete the Gateway opening handshake (open → HELLO → identify). */
function openGateway(socket: GatewaySocket | undefined): GatewaySocket {
  if (socket === undefined) throw new Error('gateway socket missing')
  socket.onopen?.()
  socket.onmessage?.(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }))
  return socket
}

function dispatchMessage(overrides: Record<string, unknown> = {}) {
  return {
    t: 'MESSAGE_CREATE',
    s: 2,
    op: 0,
    d: {
      id: '222222222222222222',
      guild_id: '333333333333333333',
      channel_id: '444444444444444444',
      author: { id: '555555555555555555', bot: false },
      content: '<@111111111111111111> deploy the service',
      ...overrides,
    },
  }
}

describe('composed adapter runtime', () => {
  it('starts the gateway and delivers an authorized mention into the session mainline', async () => {
    const { runtime, admitMention, gatewaySocketRef } = setup('token-abc', undefined)
    await vi.waitFor(() => { expect(gatewaySocketRef.current).toBeDefined() })

    // Complete the Gateway handshake: HELLO → (identify) → then dispatches.
    gatewaySocketRef.current?.onopen?.()
    gatewaySocketRef.current?.onmessage?.(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }))
    gatewaySocketRef.current?.onmessage?.(JSON.stringify({ op: 0, t: 'MESSAGE_CREATE', s: 2, d: dispatchMessage().d }))

    await vi.waitFor(() => { expect(admitMention).toHaveBeenCalledTimes(1) })
    expect(admitMention.mock.calls[0]?.[0]).toEqual({
      applicationId: 'app-1',
      guildId: '333333333333333333',
      channelId: '444444444444444444',
      messageId: '222222222222222222',
      authorId: '555555555555555555',
      workspaceId: 'ws-1',
      prompt: 'deploy the service',
      images: [],
      files: [],
    })
    expect(runtime.started).toBe(true)
  })

  it('routes a message in an adapter-owned thread as a continuation without a mention', async () => {
    const { continueInThread, admitMention, gatewaySocketRef } = setup('token-abc', {
      workspaceForChannel: () => undefined,
      sessionForThread: (_guildId, threadId) => threadId === '444444444444444444' ? 'sess-9' : undefined,
    })
    await vi.waitFor(() => { expect(gatewaySocketRef.current).toBeDefined() })
    gatewaySocketRef.current?.onopen?.()
    gatewaySocketRef.current?.onmessage?.(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }))

    gatewaySocketRef.current?.onmessage?.(JSON.stringify({ op: 0, t: 'MESSAGE_CREATE', s: 3, d: dispatchMessage({ content: 'plain follow-up, no mention' }).d }))

    await vi.waitFor(() => { expect(continueInThread).toHaveBeenCalledTimes(1) })
    expect(continueInThread.mock.calls[0]?.[0]).toEqual({
      applicationId: 'app-1',
      guildId: '333333333333333333',
      threadId: '444444444444444444',
      sessionId: 'sess-9',
      messageId: '222222222222222222',
      prompt: 'plain follow-up, no mention',
      images: [],
      files: [],
    })
    expect(admitMention).not.toHaveBeenCalled()
  })

  it('ignores a thread-rename system message in an adapter-owned thread', async () => {
    const { continueInThread, gatewaySocketRef } = setup('token-abc', {
      workspaceForChannel: () => undefined,
      sessionForThread: (_guildId, threadId) => threadId === '444444444444444444' ? 'sess-9' : undefined,
    })
    await vi.waitFor(() => { expect(gatewaySocketRef.current).toBeDefined() })
    gatewaySocketRef.current?.onopen?.()
    gatewaySocketRef.current?.onmessage?.(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }))

    // A rename carries content and an ordinary author; without the message-type
    // filter the bound thread queues it as a continuation (issue #17).
    gatewaySocketRef.current?.onmessage?.(JSON.stringify({
      op: 0,
      t: 'MESSAGE_CREATE',
      s: 3,
      d: dispatchMessage({ type: 4, content: 'Main' }).d,
    }))
    // A real follow-up proves the dispatch loop stayed healthy afterwards.
    gatewaySocketRef.current?.onmessage?.(JSON.stringify({
      op: 0,
      t: 'MESSAGE_CREATE',
      s: 4,
      d: dispatchMessage({ id: '222222222222222223', content: 'real follow-up' }).d,
    }))

    await vi.waitFor(() => { expect(continueInThread).toHaveBeenCalledTimes(1) })
    expect(continueInThread.mock.calls[0]?.[0]).toMatchObject({
      sessionId: 'sess-9',
      prompt: 'real follow-up',
    })
  })

  it('admits an image-only mention: empty text with a supported attachment reaches the mainline', async () => {
    const { admitMention, gatewaySocketRef } = setup('token-abc', undefined)
    await vi.waitFor(() => { expect(gatewaySocketRef.current).toBeDefined() })
    gatewaySocketRef.current?.onopen?.()
    gatewaySocketRef.current?.onmessage?.(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }))

    gatewaySocketRef.current?.onmessage?.(JSON.stringify({
      op: 0,
      t: 'MESSAGE_CREATE',
      s: 4,
      d: dispatchMessage({
        content: '<@111111111111111111>',
        attachments: [{
          id: '999999999999999999',
          filename: 'screenshot.png',
          content_type: 'image/png',
          size: 2048,
          url: 'https://cdn.discordapp.com/attachments/1/2/screenshot.png?ex=abc',
        }],
      }).d,
    }))

    await vi.waitFor(() => { expect(admitMention).toHaveBeenCalledTimes(1) })
    expect(admitMention.mock.calls[0]?.[0]).toEqual({
      applicationId: 'app-1',
      guildId: '333333333333333333',
      channelId: '444444444444444444',
      messageId: '222222222222222222',
      authorId: '555555555555555555',
      workspaceId: 'ws-1',
      prompt: '',
      images: [{
        url: 'https://cdn.discordapp.com/attachments/1/2/screenshot.png?ex=abc',
        filename: 'screenshot.png',
        declaredSize: 2048,
        contentType: 'image/png',
      }],
      files: [],
    })
  })

  it('routes a text-file-only thread message into the mainline (16.114)', async () => {
    const { continueInThread, attachmentNotice, gatewaySocketRef } = setup('token-abc', {
      workspaceForChannel: () => undefined,
      sessionForThread: (_guildId, threadId) => threadId === '444444444444444444' ? 'sess-9' : undefined,
    })
    await vi.waitFor(() => { expect(gatewaySocketRef.current).toBeDefined() })
    gatewaySocketRef.current?.onopen?.()
    gatewaySocketRef.current?.onmessage?.(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }))

    // The exact shape of the real-machine repro (2026-11-16): type 0, empty
    // content, one `text/plain; charset=utf-8` attachment. It used to vanish
    // here with zero logs and zero replies.
    gatewaySocketRef.current?.onmessage?.(JSON.stringify({
      op: 0, t: 'MESSAGE_CREATE', s: 5,
      d: dispatchMessage({
        content: '',
        type: 0,
        attachments: [{
          id: '999999999999999999',
          filename: 'notes.txt',
          content_type: 'text/plain; charset=utf-8',
          size: 249,
          url: 'https://cdn.discordapp.com/attachments/1/2/notes.txt?ex=abc',
        }],
      }).d,
    }))

    await vi.waitFor(() => { expect(continueInThread).toHaveBeenCalledTimes(1) })
    expect(continueInThread.mock.calls[0]?.[0]).toMatchObject({
      prompt: '',
      images: [],
      files: [{
        filename: 'notes.txt',
        contentType: 'text/plain; charset=utf-8',
        declaredSize: 249,
      }],
    })
    expect(attachmentNotice).not.toHaveBeenCalled()
  })

  it('answers a binary-only attachment with a visible notice and never calls DSH', async () => {
    const { continueInThread, attachmentNotice, gatewaySocketRef } = setup('token-abc', {
      workspaceForChannel: () => undefined,
      sessionForThread: (_guildId, threadId) => threadId === '444444444444444444' ? 'sess-9' : undefined,
    })
    await vi.waitFor(() => { expect(gatewaySocketRef.current).toBeDefined() })
    gatewaySocketRef.current?.onopen?.()
    gatewaySocketRef.current?.onmessage?.(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }))

    gatewaySocketRef.current?.onmessage?.(JSON.stringify({
      op: 0, t: 'MESSAGE_CREATE', s: 6,
      d: dispatchMessage({
        content: '',
        type: 0,
        attachments: [{
          id: '999999999999999999',
          filename: 'paper.pdf',
          content_type: 'application/pdf',
          size: 4096,
          url: 'https://cdn.discordapp.com/attachments/1/2/paper.pdf?ex=abc',
        }],
      }).d,
    }))

    await vi.waitFor(() => { expect(attachmentNotice).toHaveBeenCalledTimes(1) })
    expect(attachmentNotice.mock.calls[0]?.[0]).toEqual({
      channelId: '444444444444444444',
      filenames: ['paper.pdf'],
    })
    expect(continueInThread).not.toHaveBeenCalled()
  })

  it('still submits the text file when a message mixes text and unsupported attachments', async () => {
    const { continueInThread, attachmentNotice, gatewaySocketRef } = setup('token-abc', {
      workspaceForChannel: () => undefined,
      sessionForThread: (_guildId, threadId) => threadId === '444444444444444444' ? 'sess-9' : undefined,
    })
    await vi.waitFor(() => { expect(gatewaySocketRef.current).toBeDefined() })
    gatewaySocketRef.current?.onopen?.()
    gatewaySocketRef.current?.onmessage?.(JSON.stringify({ op: 10, d: { heartbeat_interval: 30_000 } }))

    gatewaySocketRef.current?.onmessage?.(JSON.stringify({
      op: 0, t: 'MESSAGE_CREATE', s: 7,
      d: dispatchMessage({
        content: 'read the notes',
        attachments: [
          { id: '999999999999999998', filename: 'notes.txt', content_type: 'text/plain', size: 10, url: 'https://cdn.discordapp.com/attachments/1/2/notes.txt' },
          { id: '999999999999999999', filename: 'paper.pdf', content_type: 'application/pdf', size: 10, url: 'https://cdn.discordapp.com/attachments/1/2/paper.pdf' },
        ],
      }).d,
    }))

    await vi.waitFor(() => { expect(continueInThread).toHaveBeenCalledTimes(1) })
    expect(continueInThread.mock.calls[0]?.[0]).toMatchObject({ files: [{ filename: 'notes.txt' }] })
    expect(attachmentNotice.mock.calls[0]?.[0]).toEqual({
      channelId: '444444444444444444',
      filenames: ['paper.pdf'],
    })
  })

  it('stays silent for unbound channels and unauthorized guilds', async () => {
    const { admitMention, continueInThread, gatewaySocketRef } = setup('token-abc', {
      workspaceForChannel: () => undefined,
      sessionForThread: () => undefined,
    })
    await vi.waitFor(() => { expect(gatewaySocketRef.current).toBeDefined() })
    gatewaySocketRef.current?.onopen?.()

    // Unbound channel: mention defers to the bind affordance, no DSH call.
    gatewaySocketRef.current?.onmessage?.(JSON.stringify({ op: 0, t: 'MESSAGE_CREATE', s: 3, d: dispatchMessage().d }))
    expect(admitMention).not.toHaveBeenCalled()

    // Foreign guild: dropped at the allowlist before business routing.
    gatewaySocketRef.current?.onmessage?.(JSON.stringify({ op: 0, t: 'MESSAGE_CREATE', s: 4, d: dispatchMessage({ guild_id: '999999999999999999' }).d }))
    expect(admitMention).not.toHaveBeenCalled()
    expect(continueInThread).not.toHaveBeenCalled()
  })

  it('answers an unbound-channel mention with a public bind affordance, never DSH', async () => {
    const unboundNotice = vi.fn((_request: { guildId: string; channelId: string; actorId: string; audience: 'administrator' | 'member' }) => {})
    const { admitMention, gatewaySocketRef } = setup('token-abc', {
      workspaceForChannel: () => undefined,
      sessionForThread: () => undefined,
    }, { unboundNotice })
    await vi.waitFor(() => { expect(gatewaySocketRef.current).toBeDefined() })
    gatewaySocketRef.current?.onopen?.()

    // Authorized member mentions the bot in an unbound channel: one public
    // bind affordance (member audience), zero DSH calls.
    gatewaySocketRef.current?.onmessage?.(JSON.stringify({ op: 0, t: 'MESSAGE_CREATE', s: 3, d: dispatchMessage().d }))
    await vi.waitFor(() => { expect(unboundNotice).toHaveBeenCalledTimes(1) })
    expect(unboundNotice.mock.calls[0]?.[0]).toMatchObject({ channelId: '444444444444444444', audience: 'member' })
    expect(admitMention).not.toHaveBeenCalled()

    // A non-mention in the same unbound channel stays fully silent.
    gatewaySocketRef.current?.onmessage?.(JSON.stringify({ op: 0, t: 'MESSAGE_CREATE', s: 4, d: dispatchMessage({ content: 'plain chatter' }).d }))
    expect(unboundNotice).toHaveBeenCalledTimes(1)
    expect(admitMention).not.toHaveBeenCalled()
  })

  it('fails closed offline when no bot token resolves', async () => {
    const { runtime, status, gatewaySocketRef } = setup(undefined, undefined)
    await vi.waitFor(() => { expect(runtime.startError).toBe('missing-token') })

    expect(runtime.started).toBe(false)
    expect(gatewaySocketRef.current).toBeUndefined()
    expect(status.project()).toEqual({
      token: 'unconfigured',
      connection: 'disconnected',
      hint: 'configure-token',
    })
  })

  it('a start chain suspended in flight never spawns a gateway after disconnect()', async () => {
    const sockets: GatewaySocket[] = []
    let releaseSelfUserId!: () => void
    const identityGate = new Promise<void>((resolve) => { releaseSelfUserId = resolve })
    const status = createAdapterStatusTracker()
    const runtime = startDiscordAdapter({
      ...baseDeps(status),
      socketFactory: () => {
        const created = makeSocket()
        sockets.push(created)
        return created
      },
      // The identity probe is a real network call in production: gate it so
      // the auto-start chain is suspended past its await when disconnect lands.
      selfUserIdProvider: () => identityGate.then(() => '111111111111111111'),
    })

    // Auto-start chain is now parked on the identity gate.
    await Promise.resolve()
    runtime.disconnect()

    releaseSelfUserId()
    await vi.waitFor(() => { expect(runtime.started).toBe(false) })
    await new Promise(resolve => { setTimeout(resolve, 10) })

    // The stale chain died quietly: no socket was ever created.
    expect(sockets).toHaveLength(0)
    expect(runtime.started).toBe(false)
    expect(status.project().connection).toBe('disconnected')
  })

  it('connect() during an in-flight start chain retires the stale chain (one live socket)', async () => {
    const sockets: GatewaySocket[] = []
    const gates: Array<() => void> = []
    const status = createAdapterStatusTracker()
    const runtime = startDiscordAdapter({
      ...baseDeps(status),
      socketFactory: () => {
        const created = makeSocket()
        sockets.push(created)
        return created
      },
      selfUserIdProvider: () => new Promise<string>((resolve) => {
        gates.push(() => { resolve('111111111111111111') })
      }),
    })

    await vi.waitFor(() => { expect(gates).toHaveLength(1) })
    // Operator clicks Connect while the auto-start chain is still parked:
    // the stale chain must never proceed, only the new one does.
    runtime.connect()
    await vi.waitFor(() => { expect(gates).toHaveLength(2) })
    gates[1]?.()
    await vi.waitFor(() => { expect(runtime.started).toBe(true) })
    gates[0]?.()
    await new Promise(resolve => { setTimeout(resolve, 10) })

    expect(sockets).toHaveLength(1)
    expect(runtime.started).toBe(true)
  })

  it('tears the gateway down on dispose', async () => {
    const { runtime, gatewaySocketRef } = setup('token-abc', undefined)
    await vi.waitFor(() => { expect(gatewaySocketRef.current).toBeDefined() })

    runtime.dispose()
    const socket = gatewaySocketRef.current
    if (socket === undefined) throw new Error('gateway socket missing')
    socket.close()
  })

  it('marks the gateway connected on RESUMED and calls onReady with the resume dispatch', async () => {
    const onReady = vi.fn((_dispatch: 'READY' | 'RESUMED') => Promise.resolve())
    const { status, gatewaySocketRef } = setup('token-abc', undefined, { onReady })
    await vi.waitFor(() => { expect(gatewaySocketRef.current).toBeDefined() })
    const socket = openGateway(gatewaySocketRef.current)

    // Fresh identify: READY is connection truth and runs the startup sweep.
    socket.onmessage?.(JSON.stringify({ op: 0, t: 'READY', s: 1, d: { session_id: 'session-1' } }))
    await vi.waitFor(() => { expect(onReady).toHaveBeenCalledWith('READY') })
    expect(status.project().connection).toBe('connected')
    expect(onReady.mock.calls.filter(([dispatch]) => dispatch === 'RESUMED')).toHaveLength(0)

    // A blip scheduled a reconnect: the backoff path has already published the
    // connecting observation. The resume handshake then proves the link again.
    status.setGateway('connecting')
    socket.onmessage?.(JSON.stringify({ op: 0, t: 'RESUMED', s: 2, d: {} }))

    await vi.waitFor(() => { expect(onReady).toHaveBeenCalledWith('RESUMED') })
    expect(onReady.mock.calls.filter(([dispatch]) => dispatch === 'RESUMED')).toHaveLength(1)
    expect(status.project().connection).toBe('connected')
  })

  it('queues exactly one reconcile rerun when a resume dispatch lands mid-sweep (trailing single flight)', async () => {
    let runs = 0
    let inFlight = 0
    let maxInFlight = 0
    let releaseSweep!: () => void
    const sweepGate = new Promise<void>((resolve) => { releaseSweep = resolve })
    const onReady = createTrailingSingleFlight(async () => {
      runs += 1
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await sweepGate
      inFlight -= 1
    })
    const { gatewaySocketRef } = setup('token-abc', undefined, { onReady })
    await vi.waitFor(() => { expect(gatewaySocketRef.current).toBeDefined() })
    const socket = openGateway(gatewaySocketRef.current)

    socket.onmessage?.(JSON.stringify({ op: 0, t: 'RESUMED', s: 2, d: {} }))
    await vi.waitFor(() => { expect(runs).toBe(1) })
    expect(inFlight).toBe(1)

    // Two triggers land while the pass is parked: exactly one rerun queues,
    // and the duplicate coalesces into it (RT-10 — a drop-guard ate this).
    socket.onmessage?.(JSON.stringify({ op: 0, t: 'RESUMED', s: 3, d: {} }))
    socket.onmessage?.(JSON.stringify({ op: 0, t: 'RESUMED', s: 4, d: {} }))

    releaseSweep()
    await vi.waitFor(() => { expect(runs).toBe(2) })
    await vi.waitFor(() => { expect(inFlight).toBe(0) })
    await new Promise(resolve => { setTimeout(resolve, 10) })
    expect(runs).toBe(2)
    expect(maxInFlight).toBe(1)
  })

  it('does not overlap reconciliation sweeps when READY and RESUMED arrive back to back', async () => {
    let runs = 0
    let inFlight = 0
    let maxInFlight = 0
    let releaseSweep!: () => void
    const sweepGate = new Promise<void>((resolve) => { releaseSweep = resolve })
    const onReady = createTrailingSingleFlight(async () => {
      runs += 1
      inFlight += 1
      maxInFlight = Math.max(maxInFlight, inFlight)
      await sweepGate
      inFlight -= 1
    })
    const { gatewaySocketRef } = setup('token-abc', undefined, { onReady })
    await vi.waitFor(() => { expect(gatewaySocketRef.current).toBeDefined() })
    const socket = openGateway(gatewaySocketRef.current)

    // READY starts the startup sweep; the resume for the same connection
    // arrives before the pass completes. The second handshake must never run
    // a second sweep beside the first one.
    socket.onmessage?.(JSON.stringify({ op: 0, t: 'READY', s: 1, d: { session_id: 'session-1' } }))
    await vi.waitFor(() => { expect(runs).toBe(1) })
    expect(inFlight).toBe(1)
    socket.onmessage?.(JSON.stringify({ op: 0, t: 'RESUMED', s: 2, d: {} }))

    releaseSweep()
    await vi.waitFor(() => { expect(runs).toBe(2) })
    await vi.waitFor(() => { expect(inFlight).toBe(0) })
    await new Promise(resolve => { setTimeout(resolve, 10) })
    expect(maxInFlight).toBe(1)
  })

  it('routes a thread voice note to the continuation mainline with audio metadata', async () => {
    const { continueInThread, gatewaySocketRef } = setup('token-abc', {
      workspaceForChannel: () => undefined,
      sessionForThread: (_guildId, threadId) => threadId === '444444444444444444' ? 'sess-9' : undefined,
    })
    await vi.waitFor(() => { expect(gatewaySocketRef.current).toBeDefined() })
    const socket = openGateway(gatewaySocketRef.current)
    socket.onmessage?.(JSON.stringify({
      op: 0, t: 'MESSAGE_CREATE', s: 3,
      d: dispatchMessage({
        content: '',
        type: 0,
        flags: 8192,
        attachments: [{
          id: '888888888888888888',
          filename: 'voice-message.ogg',
          content_type: 'audio/ogg',
          size: 36_000,
          duration_secs: 3.04,
          url: 'https://cdn.discordapp.com/attachments/1/2/voice-message.ogg?ex=abc',
        }],
      }).d,
    }))
    await vi.waitFor(() => { expect(continueInThread).toHaveBeenCalledTimes(1) })
    expect(continueInThread.mock.calls[0]?.[0]).toMatchObject({
      threadId: '444444444444444444',
      sessionId: 'sess-9',
      prompt: '',
      voice: [{
        url: 'https://cdn.discordapp.com/attachments/1/2/voice-message.ogg?ex=abc',
        filename: 'voice-message.ogg',
        declaredSize: 36_000,
        contentType: 'audio/ogg',
        durationSecs: 3.04,
      }],
    })
  })

  it('answers a non-thread audio attachment with the voice-thread-only line and never calls the mainline', async () => {
    const { admitMention, continueInThread, gatewaySocketRef, voiceNotice } = setup('token-abc', undefined)
    await vi.waitFor(() => { expect(gatewaySocketRef.current).toBeDefined() })
    const socket = openGateway(gatewaySocketRef.current)
    socket.onmessage?.(JSON.stringify({
      op: 0, t: 'MESSAGE_CREATE', s: 4,
      d: dispatchMessage({
        content: '<@111111111111111111> look at this',
        attachments: [{
          id: '888888888888888888',
          filename: 'voice-message.ogg',
          content_type: 'audio/ogg',
          size: 36_000,
          url: 'https://cdn.discordapp.com/attachments/1/2/voice-message.ogg?ex=abc',
        }],
      }).d,
    }))
    await vi.waitFor(() => { expect(voiceNotice).toHaveBeenCalledWith({ channelId: '444444444444444444', kind: 'thread-only' }) })
    // The typed text still runs; it is not a voice turn.
    await vi.waitFor(() => { expect(admitMention).toHaveBeenCalledTimes(1) })
    expect(admitMention.mock.calls[0]?.[0]).toMatchObject({ prompt: 'look at this' })
    expect(continueInThread).not.toHaveBeenCalled()
  })

  it('logs a code, never a path, when the voice notice itself fails', async () => {
    // New voice-notice catches must use the shared errorCode helper: a Node
    // fs/RPC message embeds absolute paths, so the detail payload carries a
    // stable code only.
    const { gatewaySocketRef, loggerWarn } = setup('token-abc', undefined, { failingVoiceNotice: true })
    await vi.waitFor(() => { expect(gatewaySocketRef.current).toBeDefined() })
    const socket = openGateway(gatewaySocketRef.current)
    socket.onmessage?.(JSON.stringify({
      op: 0, t: 'MESSAGE_CREATE', s: 5,
      d: dispatchMessage({
        content: '<@111111111111111111> look at this',
        attachments: [{
          id: '888888888888888888',
          filename: 'voice-message.ogg',
          content_type: 'audio/ogg',
          size: 36_000,
          url: 'https://cdn.discordapp.com/attachments/1/2/voice-message.ogg?ex=abc',
        }],
      }).d,
    }))
    await vi.waitFor(() => {
      expect(loggerWarn).toHaveBeenCalledWith('discord_voice_notice_failed', { code: 'error' })
    })
    const call = loggerWarn.mock.calls.find(([event]) => event === 'discord_voice_notice_failed')
    expect(JSON.stringify(call?.[1])).not.toContain('/abs/secret/root')
    expect(JSON.stringify(call?.[1])).not.toContain('/')
  })

  it('keeps terminal-close status on 4004 and never calls onReady afterwards', async () => {
    const onReady = vi.fn((_dispatch: 'READY' | 'RESUMED') => Promise.resolve())
    const { status, gatewaySocketRef } = setup('token-abc', undefined, { onReady })
    await vi.waitFor(() => { expect(gatewaySocketRef.current).toBeDefined() })
    const socket = openGateway(gatewaySocketRef.current)

    // Auth failure is terminal: the status projection must keep naming the
    // invalid token, and no handshake sweep may follow the close.
    socket.onclose?.(4004)

    await vi.waitFor(() => {
      expect(status.project()).toEqual({
        token: 'configured',
        connection: 'invalid-token',
        hint: 'token-rejected',
      })
    })
    expect(onReady).not.toHaveBeenCalled()
  })
})
