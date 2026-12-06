/**
 * Discord channel guidance (ISSUE-3): one global systemPrompt.context section
 * injected only into Discord-bound sessions. The gate is resolved per
 * assembly from the live binding table (RT-03), never throws (RT-05), and an
 * absent systemPrompt service leaves the plugin booting cleanly (RT-04).
 */

import { describe, expect, it, vi } from 'vitest'

import {
  DISCORD_GUIDANCE_CONTEXT_NAME,
  DISCORD_GUIDANCE_CONTEXT_ORDER,
  buildDiscordGuidanceText,
  createDiscordGuidanceText,
  createGuidanceProbeSink,
  describeGuidanceAssembly,
  registerDiscordGuidance,
  resolveDiscordGuidance,
  type DiscordGuidanceGate,
  type DshSystemPromptContribution,
  type DshSystemPromptFace,
} from '../src/features/discord-guidance.js'

/** The shape dsh-agent augments the public AssembleContext with. */
function assembly(sessionId: string | undefined): unknown {
  return {
    scope: {},
    signal: new AbortController().signal,
    agent: sessionId === undefined ? {} : { session: { id: sessionId } },
  }
}

function makeGate(overrides: Partial<DiscordGuidanceGate> = {}): DiscordGuidanceGate {
  const bound = new Set(['session-discord'])
  return {
    pluginEnabled: () => true,
    settingEnabled: () => true,
    fileDeliveryEnabled: () => false,
    isDiscordBound: (sessionId: string) => bound.has(sessionId),
    ...overrides,
  }
}

describe('Discord channel guidance', () => {
  it('returns the directive only for a session id in the live binding table', () => {
    const gate = makeGate()
    const text = resolveDiscordGuidance(gate, assembly('session-discord'))
    expect(text.length).toBeGreaterThan(0)
    expect(text).toContain('Discord')
    // A Web session is unbound: empty text is filtered by the host, so its
    // prompt stays byte-identical.
    expect(resolveDiscordGuidance(gate, assembly('session-web'))).toBe('')
    // No agent at all (diagnostics assembly): still empty, never throws.
    expect(resolveDiscordGuidance(gate, assembly(undefined))).toBe('')
    expect(resolveDiscordGuidance(gate, undefined)).toBe('')
    expect(resolveDiscordGuidance(gate, null)).toBe('')
  })

  it('returns an empty string after bind → retire → Web turn on the same session id', () => {
    // The membership is re-derived on every assembly from the live binding
    // table (RT-03); a reverse Set maintained once would leak the directive
    // into a Web turn on the retired session id.
    const bound = new Set(['session-1'])
    const gate = makeGate({ isDiscordBound: (sessionId: string) => bound.has(sessionId) })
    expect(resolveDiscordGuidance(gate, assembly('session-1'))).not.toBe('')
    bound.delete('session-1')
    expect(resolveDiscordGuidance(gate, assembly('session-1'))).toBe('')
  })

  it('returns an empty string when the plugin or discordGuidance setting is off', () => {
    expect(resolveDiscordGuidance(makeGate({ pluginEnabled: () => false }), assembly('session-discord'))).toBe('')
    expect(resolveDiscordGuidance(makeGate({ settingEnabled: () => false }), assembly('session-discord'))).toBe('')
  })

  it('includes the present sentence only while fileDelivery.enabled is true', () => {
    const off = buildDiscordGuidanceText({ fileDeliveryEnabled: false })
    const on = buildDiscordGuidanceText({ fileDeliveryEnabled: true })
    expect(off.length).toBeGreaterThan(0)
    expect(on).not.toBe(off)
    expect(on.startsWith(off)).toBe(true)
    expect(off.toLowerCase()).not.toContain('present')
    expect(on.toLowerCase()).toContain('present')
    // The same gate flag reaches the resolver.
    expect(resolveDiscordGuidance(makeGate({ fileDeliveryEnabled: () => true }), assembly('session-discord')))
      .toContain('present')
  })

  it('returns an empty string instead of throwing when the gate runs after disposal', () => {
    const log = vi.fn()
    const gate = makeGate({
      pluginEnabled: () => { throw new Error('plugin fibre disposed') },
      log,
    })
    expect(resolveDiscordGuidance(gate, assembly('session-discord'))).toBe('')
    expect(log).toHaveBeenCalledWith('discord_guidance_gate_threw', expect.stringContaining('plugin fibre disposed'))
  })

  it('registers once with a literal finite order of 220 and disposes exactly once', () => {
    const contributions: DshSystemPromptContribution[] = []
    const dispose = vi.fn()
    const log = vi.fn()
    const systemPrompt: DshSystemPromptFace = {
      context: (contribution) => {
        contributions.push(contribution)
        return dispose
      },
    }
    const disposer = registerDiscordGuidance({ systemPrompt, text: () => 'DIRECTIVE', log })

    expect(contributions).toHaveLength(1)
    const contribution = contributions[0]
    expect(contribution?.name).toBe(DISCORD_GUIDANCE_CONTEXT_NAME)
    expect(contribution?.name).toBe('discord:channel-guidance')
    expect(contribution?.order).toBe(DISCORD_GUIDANCE_CONTEXT_ORDER)
    expect(contribution?.order).toBe(220)
    expect(Number.isFinite(contribution?.order)).toBe(true)
    expect(contribution?.interpolate).toBe(false)
    expect(contribution?.text).toBeTypeOf('function')
    expect(typeof contribution?.text === 'function' ? (contribution.text as (context: unknown) => string)(undefined) : undefined).toBe('DIRECTIVE')
    expect(log).toHaveBeenCalledWith('discord_guidance_registered', {
      name: 'discord:channel-guidance',
      order: 220,
    })

    disposer()
    expect(dispose).toHaveBeenCalledTimes(1)
  })

  it('does not re-register or throw across a dispose/re-register cycle (HMR)', () => {
    const live = new Set<string>()
    const contributions: DshSystemPromptContribution[] = []
    const systemPrompt: DshSystemPromptFace = {
      context: (contribution) => {
        if (live.has(contribution.name)) throw new Error(`duplicate context ${contribution.name}`)
        live.add(contribution.name)
        contributions.push(contribution)
        return () => { live.delete(contribution.name) }
      },
    }
    const first = registerDiscordGuidance({ systemPrompt, text: () => 'A', log: vi.fn() })
    first()
    expect(live.size).toBe(0)
    expect(() => {
      registerDiscordGuidance({ systemPrompt, text: () => 'B', log: vi.fn() })
    }).not.toThrow()
    expect(contributions).toHaveLength(2)
    expect(live.has(DISCORD_GUIDANCE_CONTEXT_NAME)).toBe(true)
  })

  it('logs service-absent and returns a no-op disposer when systemPrompt is undefined', () => {
    const log = vi.fn()
    const disposer = registerDiscordGuidance({ systemPrompt: undefined, text: () => '', log })
    expect(log).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith('discord_guidance_service_absent')
    expect(() => { disposer() }).not.toThrow()
  })

  it('describes a probe observation without leaking data or throwing', () => {
    expect(describeGuidanceAssembly({ scope: {}, agent: { session: { id: 'session-discord' } } }, 'abc')).toEqual({
      agentPresent: true,
      sessionId: 'session-discord',
      contextKeys: ['agent', 'scope'],
      textLength: 3,
    })
    expect(describeGuidanceAssembly(undefined, '')).toEqual({
      agentPresent: false,
      sessionId: null,
      contextKeys: [],
      textLength: 0,
    })
    // A malformed agent (non-string session id) is contained.
    expect(describeGuidanceAssembly({ agent: { session: { id: 7 } } }, 'x')).toMatchObject({
      agentPresent: true,
      sessionId: null,
    })
    expect(() => describeGuidanceAssembly('not-an-object', 'x')).not.toThrow()
  })

  it('probes every assembly and never lets a probe failure break the directive', () => {
    const probe = vi.fn()
    const text = createDiscordGuidanceText(makeGate({ fileDeliveryEnabled: () => true }), probe)
    const emitted = text(assembly('session-discord'))
    expect(emitted).toContain('present')
    expect(probe).toHaveBeenCalledWith({
      agentPresent: true,
      sessionId: 'session-discord',
      contextKeys: ['agent', 'scope', 'signal'],
      textLength: emitted.length,
    })

    const log = vi.fn()
    const contained = createDiscordGuidanceText(makeGate({ log }), () => {
      throw new Error('probe sink failed')
    })
    expect(contained(assembly('session-discord'))).not.toBe('')
    expect(log).toHaveBeenCalledWith('discord_guidance_probe_threw', expect.stringContaining('probe sink failed'))
  })

  it('logs one agent-absent diagnostic and still returns no text', () => {
    const log = vi.fn()
    const text = createDiscordGuidanceText(makeGate({ log }))
    expect(text({ scope: {} })).toBe('')
    expect(text({ scope: {} })).toBe('')
    const absent = log.mock.calls.filter(([event]) => event === 'discord_guidance_agent_absent')
    expect(absent).toHaveLength(1)
    expect(absent[0]?.[1]).toEqual({ contextKeys: ['scope'] })
  })

  it('caps probe lines with the budgeted sink', () => {
    const emit = vi.fn()
    const sink = createGuidanceProbeSink(emit, { limit: 2 })
    const observation = { agentPresent: true, sessionId: 'session-discord', contextKeys: [], textLength: 1 }
    sink(observation)
    sink(observation)
    sink(observation)
    expect(emit).toHaveBeenCalledTimes(2)
    expect(emit).toHaveBeenCalledWith('discord_guidance_probe', observation)
  })
})
