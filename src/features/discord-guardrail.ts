/**
 * Discord orchestrator guardrail (ISSUE-8 / #12): one bound-only host-native
 * `systemPrompt.context` directive that tells the model how to behave when a
 * Discord thread may not be the only place the project is being worked on.
 *
 * Guidance-only, deliberately: the plugin does **not** intercept, block, deny
 * or ask on any tool call, GitHub write or subagent spawn. The host's
 * `tools/pre-execute` seam exists on this line but is not used (user decision:
 * a Discord-initiated thread should not gate routine writes with taps, and a
 * heuristic command matcher is fragile). Compliance is a model behaviour,
 * measured by observation, never guaranteed.
 *
 * Host-native only: the directive is a `systemPrompt.context` contribution, it
 * is never injected into Web/unbound/subagent assemblies, and the callback
 * never throws. Membership is re-derived from the live binding table on every
 * assembly, exactly like the shipped channel-guidance directive
 * (`discord-guidance.ts`), whose behaviour this module leaves untouched.
 */

import type { DshSystemPromptFace } from './discord-guidance.js'

/** Stable context name; a duplicate registration in one layer throws. */
export const DISCORD_GUARDRAIL_CONTEXT_NAME = 'discord:orchestrator-guardrail'
/** Literal finite order: right after the shipped channel-guidance context (220). */
export const DISCORD_GUARDRAIL_CONTEXT_ORDER = 221

/** Budget: the guardrail text alone, and the combined bound-assembly text. */
export const DISCORD_GUARDRAIL_MAX_CHARS = 900
export const DISCORD_GUARDRAIL_COMBINED_MAX_CHARS = 1_500

/**
 * Static English directive. Three rules, all advisory:
 * 1. Cross-session ownership (GR-2): another DSH session / Web lead may already
 *    own the project; ask before creating project-level artifacts or
 *    duplicating work.
 * 2. One orchestrator: no subagents / Agent Teams / parallel workstreams
 *    unless the user explicitly asks; an explicit request wins.
 * 3. One short confirmation before a GitHub write or other irreversible
 *    action; host-raised approvals/questions are the only interactive gates.
 *
 * No interpolation, no user data, no ids/paths/secrets. Length is asserted in
 * tests (`<= 900`; combined with the shipped guidance `<= 1500`) so prompt
 * bloat is caught at review time.
 */
const ORCHESTRATOR_GUARDRAIL_TEXT = [
  'Another DSH session (for example a Web lead) may already own this project. '
    + 'If work looks under way elsewhere, ask before touching it. '
    + 'Do not create project-level artifacts (reports, summaries, issues, pull requests, comments, pushes, releases) '
    + 'or duplicate existing work from this thread unless the user directly asks and you acknowledge in one line '
    + 'that this thread owns it. If one exists, summarize or update it instead of duplicating it.',
  'Treat this thread as one orchestrator: do not spawn subagents, Agent Teams, or parallel workstreams '
    + 'unless the user explicitly asks in this thread; an explicit request wins and needs no second confirmation loop.',
  'Before a GitHub write or another irreversible action here, ask one short confirmation question and wait; '
    + 'a clear go-ahead counts. Approvals or questions DSH raises as buttons or selects are the only interactive '
    + 'gates — answer them, do not re-ask.',
].join(' ')

/** The one directive text (English only; never contains user data). */
export function buildOrchestratorGuardrailText(): string {
  return ORCHESTRATOR_GUARDRAIL_TEXT
}

/** Per-assembly facts that decide whether the directive is emitted. */
export interface DiscordGuardrailGate {
  pluginEnabled(): boolean
  settingEnabled(): boolean
  isDiscordBound(sessionId: string): boolean
  log?: (event: string, detail?: unknown) => void
}

/** Read the session id dsh-agent adds to the assembly context. Never throws. */
function sessionIdOf(context: unknown): string | undefined {
  try {
    const agent = (context as { agent?: unknown } | null | undefined)?.agent
    if (typeof agent !== 'object' || agent === null) return undefined
    const session = (agent as { session?: unknown }).session
    if (typeof session !== 'object' || session === null) return undefined
    const id = (session as { id?: unknown }).id
    return typeof id === 'string' && id !== '' ? id : undefined
  } catch {
    return undefined
  }
}

/**
 * Per-assembly gate; NEVER throws — a failing gate degrades to no text, so a
 * disposed plugin fiber can never break a prompt assembly. Non-Discord
 * assemblies return '', which the host filters out (byte-identical prompt).
 */
export function resolveDiscordGuardrail(gate: DiscordGuardrailGate, context: unknown): string {
  try {
    if (!gate.pluginEnabled() || !gate.settingEnabled()) return ''
    const sessionId = sessionIdOf(context)
    if (sessionId === undefined) return ''
    if (!gate.isDiscordBound(sessionId)) return ''
    return ORCHESTRATOR_GUARDRAIL_TEXT
  } catch (cause: unknown) {
    gate.log?.('discord_guardrail_gate_threw', String(cause))
    return ''
  }
}

/**
 * Register the bound-only context once and return its disposer. A host without
 * the `systemPrompt` service still boots: one service-absent diagnostic and a
 * no-op disposer. The measured literal length is logged once at registration
 * so prompt-bloat regressions are visible in the diagnostics.
 */
export function registerDiscordGuardrail(input: {
  systemPrompt: DshSystemPromptFace | undefined
  text: (context: unknown) => string
  log: (event: string, detail?: unknown) => void
}): () => void {
  const systemPrompt = input.systemPrompt
  if (systemPrompt === undefined) {
    input.log('discord_guardrail_service_absent')
    return () => {}
  }
  const dispose = systemPrompt.context({
    name: DISCORD_GUARDRAIL_CONTEXT_NAME,
    order: DISCORD_GUARDRAIL_CONTEXT_ORDER,
    interpolate: false,
    text: input.text,
  })
  input.log('discord_guardrail_registered', {
    name: DISCORD_GUARDRAIL_CONTEXT_NAME,
    order: DISCORD_GUARDRAIL_CONTEXT_ORDER,
    chars: ORCHESTRATOR_GUARDRAIL_TEXT.length,
  })
  return () => {
    try {
      dispose()
    } catch (cause: unknown) {
      input.log('discord_guardrail_dispose_threw', String(cause))
    }
  }
}
