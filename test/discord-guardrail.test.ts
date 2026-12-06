/**
 * Discord orchestrator guardrail (ISSUE-8 / #12): one bound-only
 * systemPrompt.context directive, guidance-only. The gate is resolved per
 * assembly from the live binding table, never throws, and an absent
 * systemPrompt service leaves the plugin booting cleanly.
 *
 * There is deliberately nothing here about `tools/pre-execute`, matchers or
 * approvals: the plugin blocks nothing (Remediation v3, user decision).
 */

import { describe, expect, it, vi } from 'vitest'

import {
  DISCORD_GUARDRAIL_COMBINED_MAX_CHARS,
  DISCORD_GUARDRAIL_CONTEXT_NAME,
  DISCORD_GUARDRAIL_CONTEXT_ORDER,
  DISCORD_GUARDRAIL_MAX_CHARS,
  buildOrchestratorGuardrailText,
  registerDiscordGuardrail,
  resolveDiscordGuardrail,
  type DiscordGuardrailGate,
} from '../src/features/discord-guardrail.js'
import {
  buildDiscordGuidanceText,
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

function makeGate(overrides: Partial<DiscordGuardrailGate> = {}): DiscordGuardrailGate {
  const bound = new Set(['session-discord'])
  return {
    pluginEnabled: () => true,
    settingEnabled: () => true,
    isDiscordBound: (sessionId: string) => bound.has(sessionId),
    ...overrides,
  }
}

describe('Discord orchestrator guardrail', () => {
  it('returns the guardrail text only for a session id in the live binding table', () => {
    const gate = makeGate()
    const text = resolveDiscordGuardrail(gate, assembly('session-discord'))
    expect(text.length).toBeGreaterThan(0)
    expect(text).toContain('orchestrator')
    // A Web session is unbound: empty text is filtered by the host, so its
    // prompt stays byte-identical.
    expect(resolveDiscordGuardrail(gate, assembly('session-web'))).toBe('')
    // No agent at all (diagnostics assembly): still empty, never throws.
    expect(resolveDiscordGuardrail(gate, assembly(undefined))).toBe('')
    expect(resolveDiscordGuardrail(gate, undefined)).toBe('')
    expect(resolveDiscordGuardrail(gate, null)).toBe('')
  })

  it('contains the cross-session ownership rule (GR-2)', () => {
    // Delta review condition: the directive must say another DSH session may
    // already own the project and forbid project-level artifacts without a
    // direct request + acknowledgement.
    const text = buildOrchestratorGuardrailText()
    expect(text).toContain('Another DSH session')
    expect(text).toContain('Web lead')
    expect(text).toContain('project-level artifacts')
    expect(text).toContain('duplicat')
    expect(text).toContain('confirmation')
  })

  it('returns nothing after bind → retire → Web turn on the same session id', () => {
    // Membership is re-derived on every assembly from the live binding table;
    // a reverse Set maintained once would leak the directive into a Web turn
    // on the retired session id.
    const bound = new Set(['session-1'])
    const gate = makeGate({ isDiscordBound: (sessionId: string) => bound.has(sessionId) })
    expect(resolveDiscordGuardrail(gate, assembly('session-1'))).not.toBe('')
    bound.delete('session-1')
    expect(resolveDiscordGuardrail(gate, assembly('session-1'))).toBe('')
  })

  it('returns nothing when the plugin or orchestratorGuardrail setting is off', () => {
    expect(resolveDiscordGuardrail(makeGate({ pluginEnabled: () => false }), assembly('session-discord'))).toBe('')
    expect(resolveDiscordGuardrail(makeGate({ settingEnabled: () => false }), assembly('session-discord'))).toBe('')
  })

  it('never throws and logs gate errors when a gate callback throws', () => {
    const log = vi.fn()
    const gate = makeGate({
      pluginEnabled: () => { throw new Error('plugin fibre disposed') },
      log,
    })
    expect(resolveDiscordGuardrail(gate, assembly('session-discord'))).toBe('')
    expect(log).toHaveBeenCalledWith('discord_guardrail_gate_threw', expect.stringContaining('plugin fibre disposed'))
    // A throwing membership check is equally contained.
    const membershipLog = vi.fn()
    const throwingBound = makeGate({
      isDiscordBound: () => { throw new Error('binding table gone') },
      log: membershipLog,
    })
    expect(resolveDiscordGuardrail(throwingBound, assembly('session-discord'))).toBe('')
    expect(membershipLog).toHaveBeenCalledWith(
      'discord_guardrail_gate_threw',
      expect.stringContaining('binding table gone'),
    )
  })

  it('registers exactly one context named discord:orchestrator-guardrail with literal order 221 and disposes once', () => {
    const contributions: DshSystemPromptContribution[] = []
    const dispose = vi.fn()
    const log = vi.fn()
    const systemPrompt: DshSystemPromptFace = {
      context: (contribution) => {
        contributions.push(contribution)
        return dispose
      },
    }
    const disposer = registerDiscordGuardrail({ systemPrompt, text: () => 'DIRECTIVE', log })

    expect(contributions).toHaveLength(1)
    const contribution = contributions[0]
    expect(contribution?.name).toBe(DISCORD_GUARDRAIL_CONTEXT_NAME)
    expect(contribution?.name).toBe('discord:orchestrator-guardrail')
    expect(contribution?.order).toBe(DISCORD_GUARDRAIL_CONTEXT_ORDER)
    expect(contribution?.order).toBe(221)
    expect(Number.isFinite(contribution?.order)).toBe(true)
    expect(contribution?.interpolate).toBe(false)
    expect(contribution?.text).toBeTypeOf('function')
    expect(typeof contribution?.text === 'function' ? (contribution.text as (context: unknown) => string)(undefined) : undefined).toBe('DIRECTIVE')
    expect(log).toHaveBeenCalledWith('discord_guardrail_registered', {
      name: 'discord:orchestrator-guardrail',
      order: 221,
      chars: buildOrchestratorGuardrailText().length,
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
    const first = registerDiscordGuardrail({ systemPrompt, text: () => 'A', log: vi.fn() })
    first()
    expect(live.size).toBe(0)
    expect(() => {
      registerDiscordGuardrail({ systemPrompt, text: () => 'B', log: vi.fn() })
    }).not.toThrow()
    expect(contributions).toHaveLength(2)
    expect(live.has(DISCORD_GUARDRAIL_CONTEXT_NAME)).toBe(true)
  })

  it('logs service-absent and returns a no-op disposer when systemPrompt is undefined', () => {
    const log = vi.fn()
    const disposer = registerDiscordGuardrail({ systemPrompt: undefined, text: () => '', log })
    expect(log).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith('discord_guardrail_service_absent')
    expect(() => { disposer() }).not.toThrow()
  })

  it('keeps the directive within the character budget and free of interpolation tokens', () => {
    const guardrail = buildOrchestratorGuardrailText()
    expect(guardrail.length).toBeLessThanOrEqual(DISCORD_GUARDRAIL_MAX_CHARS)
    expect(guardrail.length).toBeLessThanOrEqual(900)
    expect(guardrail).not.toContain('{{')
    // Combined bound-assembly budget: shipped guidance (with present sentence,
    // the default) plus this directive must stay bounded.
    const guidance = buildDiscordGuidanceText({ fileDeliveryEnabled: true })
    expect(guidance.length + guardrail.length).toBeLessThanOrEqual(DISCORD_GUARDRAIL_COMBINED_MAX_CHARS)
    expect(guidance.length + guardrail.length).toBeLessThanOrEqual(1_500)
    // No user data or Discord snowflakes can appear in a static literal.
    expect(guardrail).not.toMatch(/\d{17,20}/u)
    expect(guardrail).not.toContain('http')
  })
})
