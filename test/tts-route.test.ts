/**
 * The read-aloud interaction seam (ISSUE-7 / PR 11a): deferred ack, a
 * visible synthesizing ephemeral, the at-most-once service call, mapped
 * one-liners, authorization, and the unchanged expired-control path for a
 * stale custom id.
 */

import { describe, expect, it, vi } from 'vitest'

import { createComponentRegistry } from '../src/discord/components.js'
import { createInteractionRouter, type InteractionRouterDeps } from '../src/features/interaction-router.js'
import type { TtsDeliverOutcome } from '../src/features/tts.js'
import type { NormalizedInteraction } from '../src/gateway/inbound.js'
import { createCopy } from '../src/i18n.js'

const GUILD = '310000000000000001'
const ACTOR = '100000000000000001'
const TOKEN = 'interaction-token-1'
const APP = 'app-1'

const copy = createCopy()

interface RequestCall {
  method: string
  path: string
  body?: unknown
}

function createHarness(options: {
  ttsRequest?: false | ((input: { threadId: string; answerMessageId: string; text: string }) => Promise<TtsDeliverOutcome>)
  authorized?: boolean
} = {}) {
  const registry = createComponentRegistry()
  const requestCalls: RequestCall[] = []
  const ttsRequest = vi.fn(options.ttsRequest === false
    ? undefined
    : options.ttsRequest ?? (() => Promise.resolve<TtsDeliverOutcome>({ outcome: 'delivered', engine: 'say', fallback: false })))
  const componentFollowUp = vi.fn(() => Promise.resolve())
  const rest = {
    request: (method: string, path: string, body?: unknown) => {
      requestCalls.push({ method, path, body })
      if (method === 'POST' && path.startsWith('/webhooks/')) {
        return Promise.resolve({ outcome: 'completed' as const, status: 200, body: { id: 'eph-1' } })
      }
      return Promise.resolve({ outcome: 'completed' as const, status: 200, body: {} })
    },
  }
  const authorized = options.authorized ?? true
  const deps = {
    policy: () => ({
      allowedGuildIds: [GUILD],
      memberUserIds: authorized ? [ACTOR] : [],
      memberRoleIds: [],
      administratorUserIds: [],
      administratorRoleIds: [],
      deniedUserIds: [],
      deniedRoleIds: [],
      hostOperatorUserIds: [],
    }),
    applicationId: () => APP,
    registry,
    copy,
    componentFollowUp,
    rest: () => Promise.resolve(rest),
    log: () => {},
    warn: () => {},
    ...(options.ttsRequest === false
      ? {}
      : {
          ttsRequest: ttsRequest as unknown as NonNullable<InteractionRouterDeps['ttsRequest']>,
        }),
  } as unknown as InteractionRouterDeps
  return { registry, requestCalls, ttsRequest, componentFollowUp, router: createInteractionRouter(deps) }
}

function click(customId: string, options: {
  interactionId?: string
  componentMessageId?: string
  memberPermissions?: string
} = {}): NormalizedInteraction {
  return {
    kind: 'interaction',
    interactionId: options.interactionId ?? '990000000000000001',
    interactionType: 3,
    guildId: GUILD,
    channelId: '320000000000000001',
    actorId: ACTOR,
    roleIds: [],
    memberPermissions: options.memberPermissions ?? '0',
    componentMessageId: options.componentMessageId ?? '330000000000000001',
    selectValues: [],
    modalFields: [],
    isBot: false,
    commandName: '',
    data: { custom_id: customId },
  }
}

function registerButton(registry: ReturnType<typeof createComponentRegistry>, text = 'The answer to read aloud.'): string {
  return registry.register({
    kind: 'tts-read-aloud',
    sessionId: 'sess-1',
    threadId: 'thread-1',
    text,
    truncated: false,
    expiresAtMs: Date.now() + 60_000,
  })
}

const OUTCOME_COPY: Array<{ outcome: TtsDeliverOutcome; expected: string }> = [
  { outcome: { outcome: 'in-flight' }, expected: copy.ttsAlreadyGenerating },
  { outcome: { outcome: 'already-delivered' }, expected: copy.ttsAlreadyDone },
  { outcome: { outcome: 'unconfirmed' }, expected: copy.ttsUploadUnconfirmed },
  { outcome: { outcome: 'unavailable' }, expected: copy.ttsUnavailable },
  { outcome: { outcome: 'failed' }, expected: copy.ttsFailed },
  { outcome: { outcome: 'empty' }, expected: copy.ttsFailed },
  { outcome: { outcome: 'disabled' }, expected: copy.expiredControl },
]

describe('read-aloud interaction route', () => {
  it('acks the click, shows a synthesizing ephemeral, and deletes it on success', async () => {
    const harness = createHarness()
    const customId = registerButton(harness.registry)
    await harness.router.route(click(customId), TOKEN)

    // 1. Deferred ack (type 6) BEFORE any synthesis work.
    const ack = harness.requestCalls[0]
    expect(ack?.method).toBe('POST')
    expect(ack?.path).toBe(`/interactions/990000000000000001/${TOKEN}/callback`)
    expect(ack?.body).toEqual({ type: 6 })
    // 2. One visible synthesizing ephemeral.
    const ephemeral = harness.requestCalls.find(call => call.method === 'POST' && call.path === `/webhooks/${APP}/${TOKEN}`)
    expect((ephemeral?.body as { content?: string } | undefined)?.content).toBe(copy.ttsSynthesizing)
    // 3. The service ran with the interaction's parent message and the
    //    registered sanitized text.
    expect(harness.ttsRequest).toHaveBeenCalledWith({
      threadId: 'thread-1',
      answerMessageId: '330000000000000001',
      text: 'The answer to read aloud.',
    })
    // 4. Success deletes the ephemeral; the silent attachment is the result.
    const deleted = harness.requestCalls.find(call => call.method === 'DELETE')
    expect(deleted?.path).toBe(`/webhooks/${APP}/${TOKEN}/messages/eph-1`)
    expect(harness.componentFollowUp).not.toHaveBeenCalled()
  })

  it('edits the ephemeral to the mapped line on duplicate, unavailable, failed, and unconfirmed outcomes', async () => {
    for (const [index, { outcome, expected }] of OUTCOME_COPY.entries()) {
      const harness = createHarness({ ttsRequest: () => Promise.resolve(outcome) })
      const customId = registerButton(harness.registry)
      await harness.router.route(click(customId, {
        interactionId: `99000000000000000${String(index)}`,
      }), TOKEN)
      const edited = harness.requestCalls.find(call => call.method === 'PATCH')
      expect(edited?.path).toBe(`/webhooks/${APP}/${TOKEN}/messages/eph-1`)
      expect((edited?.body as { content?: string } | undefined)?.content).toBe(expected)
      expect(harness.requestCalls.some(call => call.method === 'DELETE')).toBe(false)
    }
  })

  it('denies an unauthorized click without calling synthesis', async () => {
    const harness = createHarness({ authorized: false })
    const customId = registerButton(harness.registry)
    await harness.router.route(click(customId), TOKEN)
    expect(harness.ttsRequest).not.toHaveBeenCalled()
    expect(harness.componentFollowUp).toHaveBeenCalledWith(
      '990000000000000001',
      TOKEN,
      copy.ttsNotAllowed,
    )
    expect(harness.requestCalls.some(call => call.method === 'POST' && call.path.startsWith('/webhooks/'))).toBe(false)
  })

  it('answers a stale custom id with the expired-control path and no synthesis', async () => {
    const harness = createHarness()
    await harness.router.route(click('dc:never-registered'), TOKEN)
    expect(harness.ttsRequest).not.toHaveBeenCalled()
    expect(harness.componentFollowUp).toHaveBeenCalledWith(
      '990000000000000001',
      TOKEN,
      copy.expiredControl,
    )
    // An older rig without the TTS seam answers the same way.
    const legacy = createHarness({ ttsRequest: false })
    const customId = registerButton(legacy.registry)
    await legacy.router.route(click(customId, { interactionId: '990000000000000002' }), TOKEN)
    expect(legacy.componentFollowUp).toHaveBeenCalledWith(
      '990000000000000002',
      TOKEN,
      copy.expiredControl,
    )
  })

  it('derives the at-most-once key from the interaction parent message, including a continuation button', async () => {
    const harness = createHarness()
    const continuationId = registerButton(harness.registry, 'Continuation text.')
    await harness.router.route(click(continuationId, {
      interactionId: '990000000000000003',
      componentMessageId: '330000000000000099',
    }), TOKEN)
    expect(harness.ttsRequest).toHaveBeenCalledWith({
      threadId: 'thread-1',
      answerMessageId: '330000000000000099',
      text: 'Continuation text.',
    })
    // Two different answers are two independent clicks/keys.
    const second = registerButton(harness.registry, 'Second answer.')
    await harness.router.route(click(second, {
      interactionId: '990000000000000004',
      componentMessageId: '330000000000000098',
    }), TOKEN)
    expect(harness.ttsRequest).toHaveBeenNthCalledWith(2, {
      threadId: 'thread-1',
      answerMessageId: '330000000000000098',
      text: 'Second answer.',
    })
  })
})
