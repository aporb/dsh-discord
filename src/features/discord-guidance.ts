/**
 * Discord channel guidance (ISSUE-3): one global `systemPrompt.context`
 * section that tells the model it is replying in a Discord thread, injected
 * only into sessions currently bound to a thread.
 *
 * Host-native only (RT-01): there is no prompt-prefix or renderer fallback.
 * Membership is re-derived from the live binding table on every assembly
 * (RT-03), never from a reverse set that could outlive a retired binding. The
 * callback never throws (RT-05) and returns '' for every non-Discord
 * assembly — the host filters empty context text, so those prompts stay
 * byte-identical (RT-04).
 */

/** Stable context name; a duplicate registration in one layer throws. */
export const DISCORD_GUIDANCE_CONTEXT_NAME = 'discord:channel-guidance'
/**
 * Literal finite order: after WEB_SURFACE (210). `getContextOrder` accepts
 * only the host's six allocated names, so this name uses a literal value
 * (RT-02).
 */
export const DISCORD_GUIDANCE_CONTEXT_ORDER = 220

/** Probe lines are capped: the live merge-gate protocol needs a few, not a stream. */
export const DISCORD_GUIDANCE_PROBE_LIMIT = 20

/**
 * Structural slice of the host's `systemPrompt` service this module uses. A
 * local face keeps `@deepseek-ai/dsh-*` out of runtime imports; the shipped
 * wiring resolves it through the optional `ctx.get`.
 */
export interface DshSystemPromptContribution {
  name: string
  order: number
  interpolate?: boolean
  text: string | ((context: unknown) => string)
}

export interface DshSystemPromptFace {
  context(contribution: DshSystemPromptContribution): () => void
}

/** Per-assembly facts that decide whether the directive is emitted. */
export interface DiscordGuidanceGate {
  pluginEnabled(): boolean
  settingEnabled(): boolean
  fileDeliveryEnabled(): boolean
  isDiscordBound(sessionId: string): boolean
  log?: (event: string, detail?: unknown) => void
}

/**
 * Structural observation for the live merge-gate probe. Deliberately carries
 * no message content and no prompt text — only shape/length facts.
 */
export interface DiscordGuidanceProbe {
  agentPresent: boolean
  sessionId: string | null
  contextKeys: ReadonlyArray<string>
  textLength: number
}

const CORE_DIRECTIVE = [
  'You are answering in a Discord thread — a separate, mobile-first chat surface, not the DSH web UI.',
  'Lead with the outcome and keep replies short and phone-readable: short paragraphs and flat lists, no wide tables or ASCII art.',
  'Never tell the user to open a web page or app; approvals and questions use the Discord controls shown in the thread.',
  'Never put secrets, tokens, or credentials in a reply, and keep file paths and command lines short.',
].join(' ')

/** Appended only while file delivery is enabled (RT-06 cross-item promise). */
const PRESENT_DIRECTIVE = 'When the user asks for a file, call the `present` tool so the file is attached to this thread.'

/** The one directive text (English only; never contains user data). */
export function buildDiscordGuidanceText(input: { fileDeliveryEnabled: boolean }): string {
  return input.fileDeliveryEnabled ? `${CORE_DIRECTIVE} ${PRESENT_DIRECTIVE}` : CORE_DIRECTIVE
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

/** Per-assembly gate; NEVER throws — a failing gate degrades to no text (RT-05). */
export function resolveDiscordGuidance(gate: DiscordGuidanceGate, context: unknown): string {
  try {
    if (!gate.pluginEnabled() || !gate.settingEnabled()) return ''
    const sessionId = sessionIdOf(context)
    if (sessionId === undefined) return ''
    if (!gate.isDiscordBound(sessionId)) return ''
    return buildDiscordGuidanceText({ fileDeliveryEnabled: gate.fileDeliveryEnabled() })
  } catch (cause: unknown) {
    gate.log?.('discord_guidance_gate_threw', String(cause))
    return ''
  }
}

/** Structural observation for the live merge-gate probe; NEVER throws. */
export function describeGuidanceAssembly(context: unknown, text: string): DiscordGuidanceProbe {
  try {
    const record = typeof context === 'object' && context !== null
      ? context as Record<string, unknown>
      : undefined
    const agent = record?.['agent']
    return {
      agentPresent: typeof agent === 'object' && agent !== null,
      sessionId: sessionIdOf(context) ?? null,
      contextKeys: record === undefined ? [] : Object.keys(record).sort(),
      textLength: text.length,
    }
  } catch {
    return { agentPresent: false, sessionId: null, contextKeys: [], textLength: text.length }
  }
}

/**
 * Text callback factory: resolve, then hand the structural observation to the
 * optional probe. The probe is instrumentation for the CP3 live merge gate
 * and is never allowed to break an assembly (RT-04/RT-05).
 */
export function createDiscordGuidanceText(
  gate: DiscordGuidanceGate,
  probe?: (observation: DiscordGuidanceProbe) => void,
): (context: unknown) => string {
  // One-time: a service that is present but an assembly without `agent` is a
  // different failure mode from an absent service (RT-04), so it gets its own
  // record instead of being silently indistinguishable.
  let agentAbsentLogged = false
  return (context: unknown): string => {
    const text = resolveDiscordGuidance(gate, context)
    const observation = describeGuidanceAssembly(context, text)
    if (!agentAbsentLogged && !observation.agentPresent) {
      agentAbsentLogged = true
      try {
        // Only meaningful while the directive is meant to be active.
        if (gate.pluginEnabled() && gate.settingEnabled()) {
          gate.log?.('discord_guidance_agent_absent', { contextKeys: observation.contextKeys })
        }
      } catch {
        // Diagnostics must never break an assembly.
      }
    }
    if (probe !== undefined) {
      try {
        probe(observation)
      } catch (cause: unknown) {
        gate.log?.('discord_guidance_probe_threw', String(cause))
      }
    }
    return text
  }
}

/**
 * Budgeted diagnostic sink for the live probe (RT-11: machine evidence, never
 * an agent gate). Inert unless the wiring enables it through
 * `DSH_DISCORD_GUIDANCE_PROBE=1`.
 */
export function createGuidanceProbeSink(
  emit: (event: string, detail?: unknown) => void,
  options: { limit?: number } = {},
): (observation: DiscordGuidanceProbe) => void {
  const limit = options.limit ?? DISCORD_GUIDANCE_PROBE_LIMIT
  let emitted = 0
  return (observation: DiscordGuidanceProbe): void => {
    if (emitted >= limit) return
    emitted += 1
    try {
      emit('discord_guidance_probe', observation)
    } catch {
      // Diagnostics must never break an assembly.
    }
  }
}

/**
 * Register the global context once and return its disposer. A host without
 * the `systemPrompt` service still boots: one service-absent diagnostic and a
 * no-op disposer (RT-04). The shipped `inject` declaration stays unchanged.
 */
export function registerDiscordGuidance(input: {
  systemPrompt: DshSystemPromptFace | undefined
  text: (context: unknown) => string
  log: (event: string, detail?: unknown) => void
}): () => void {
  const systemPrompt = input.systemPrompt
  if (systemPrompt === undefined) {
    input.log('discord_guidance_service_absent')
    return () => {}
  }
  const dispose = systemPrompt.context({
    name: DISCORD_GUIDANCE_CONTEXT_NAME,
    order: DISCORD_GUIDANCE_CONTEXT_ORDER,
    interpolate: false,
    text: input.text,
  })
  input.log('discord_guidance_registered', {
    name: DISCORD_GUIDANCE_CONTEXT_NAME,
    order: DISCORD_GUIDANCE_CONTEXT_ORDER,
  })
  return () => {
    try {
      dispose()
    } catch (cause: unknown) {
      input.log('discord_guidance_dispose_threw', String(cause))
    }
  }
}
