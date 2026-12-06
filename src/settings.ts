import z from '@deepseek-ai/schemastery'
import type { Context } from '@deepseek-ai/cordis'

import { DISCORD_SETTINGS_NAMESPACE } from './settings-namespace.js'

export { DISCORD_SETTINGS_NAMESPACE } from './settings-namespace.js'

export type DiscordVerbosity = 'text-only' | 'essential-tools' | 'full-tools'

/**
 * present()-file delivery to bound threads. Default ON (ISSUE-9, after the
 * live C1 path was re-verified): a present() call uploads the produced files
 * into the bound thread unless the profile explicitly sets `enabled: false`.
 * The delivery pipeline itself is unchanged (live-only, at-most-once, caps,
 * containment); the setting only decides whether it runs.
 */
export interface FileDeliverySettings {
  enabled: boolean
}

/**
 * Discord voice-note transcription (ISSUE-6 / #10). Default ON: a voice note
 * in an adapter-owned thread is downloaded, decoded and transcribed locally
 * unless the profile explicitly sets `enabled: false`.
 */
export interface VoiceInputSettings {
  enabled: boolean
}

/** The TTS engines this plugin can speak with (ISSUE-7 / #11). */
export type TtsEngineId = 'say' | 'qwen3'

/**
 * On-demand read-aloud (ISSUE-7 / #11). Default OFF (Apple System Voice
 * licence: personal, non-commercial, non-public-sharing use); the only
 * control is a profile patch + reload (no card field, no command). `engine:
 * 'qwen3'` selects the opt-in warm `mlx_audio.server` tier, which the
 * operator provides; when it is down, slow, or not serving the expected
 * model, requests fall back to `say` with one notice line.
 */
export interface TtsSettings {
  enabled: boolean
  engine: TtsEngineId
  /** A `say` voice name; manual download for anything but the default. */
  voice: string
  /** Speech text cap in characters (100..4000). */
  lengthCap: number
}

export interface DiscordSettings {
  enabled: boolean
  allowedGuildIds: string[]
  memberUserIds: string[]
  memberRoleIds: string[]
  administratorUserIds: string[]
  administratorRoleIds: string[]
  deniedUserIds: string[]
  deniedRoleIds: string[]
  hostOperatorUserIds: string[]
  defaultVerbosity: DiscordVerbosity
  streamUpdateIntervalMs: number
  typingIntervalMs: number
  approvalTimeoutMs: number
  questionTimeoutMs: number
  /** Task-thread auto-archive; Discord supports exactly these four values. */
  threadAutoArchiveMinutes: ThreadAutoArchiveMinutes
  /**
   * Restrict /model select to the explicit Host-operator allowlist (the
   * switch reaches the Host-wide default). Defaults to false — single-user
   * deployments let any authorized member switch (16.42); set true to
   * re-tighten to the operator allowlist.
   */
  modelSelectOperatorOnly: boolean
  /**
   * Restrict /permission set to the explicit Host-operator allowlist.
   * Defaults to true — stricter than /model because the danger-full-access
   * preset disables BOTH sandbox and approval (16.60); single-user
   * deployments may loosen it so any authorized member can switch, mirroring
   * the loosened /model select vocabulary.
   */
  permissionSelectOperatorOnly: boolean
  /**
   * Inject the Discord channel-guidance directive into every assembly for a
   * session currently bound to a thread (ISSUE-3). Default on; a profile
   * patch + reload is the control surface (no card field this run).
   */
  discordGuidance: boolean
  /**
   * Inject the advisory single-orchestrator guardrail directive into bound
   * sessions (ISSUE-8 / #12). Default on; guidance-only, the plugin blocks
   * nothing. A profile patch + reload is the control surface (no card field
   * this run).
   */
  orchestratorGuardrail: boolean
  /** present()-file delivery to the bound thread; default on (ISSUE-9). */
  fileDelivery: FileDeliverySettings
  /** Discord voice-note transcription; default on (ISSUE-6 / #10). */
  voiceInput: VoiceInputSettings
  /**
   * One unsuppressed message per terminal state (turn finished/failed,
   * approval pending, question pending) with the invoker mentioned; default
   * on (ISSUE-4). Off = today's byte-identical silent behavior.
   */
  terminalNotifications: boolean
  /** On-demand read-aloud button; default off (ISSUE-7). */
  tts: TtsSettings
}

/** The archive durations Discord's API accepts (minutes). */
export type ThreadAutoArchiveMinutes = 60 | 1440 | 4320 | 10080
export const THREAD_AUTO_ARCHIVE_OPTIONS: readonly ThreadAutoArchiveMinutes[] = [60, 1440, 4320, 10080]

export const DEFAULT_DISCORD_SETTINGS: DiscordSettings = Object.freeze({
  enabled: false,
  allowedGuildIds: [],
  memberUserIds: [],
  memberRoleIds: [],
  administratorUserIds: [],
  administratorRoleIds: [],
  deniedUserIds: [],
  deniedRoleIds: [],
  hostOperatorUserIds: [],
  defaultVerbosity: 'essential-tools',
  streamUpdateIntervalMs: 800,
  typingIntervalMs: 7_000,
  approvalTimeoutMs: 10 * 60_000,
  questionTimeoutMs: 30 * 60_000,
  threadAutoArchiveMinutes: 1440,
  modelSelectOperatorOnly: false,
  permissionSelectOperatorOnly: true,
  discordGuidance: true,
  orchestratorGuardrail: true,
  fileDelivery: { enabled: true },
  voiceInput: { enabled: true },
  terminalNotifications: true,
  tts: { enabled: false, engine: 'say' as TtsEngineId, voice: 'Ava (Premium)', lengthCap: 1200 },
})

/**
 * Every field is volatile (0.1.7 profile-backed forms): values live-update
 * through stable per-field references without remounting the plugin fiber —
 * the exact semantics the 0.1.6 `installSection` registration provided.
 * Snowflake patterns ride the schema so the Host rejects malformed IDs at
 * write time (parity with the retired validate hook).
 */
const DISCORD_SNOWFLAKE = /^\d{17,20}$/u

const discordIdList = z.array(z.string().pattern(DISCORD_SNOWFLAKE)).default([]).volatile()

export const DiscordSettingsSchema = z.object({
  enabled: z.boolean().default(false).volatile(),
  allowedGuildIds: discordIdList,
  memberUserIds: discordIdList,
  memberRoleIds: discordIdList,
  administratorUserIds: discordIdList,
  administratorRoleIds: discordIdList,
  deniedUserIds: discordIdList,
  deniedRoleIds: discordIdList,
  hostOperatorUserIds: discordIdList,
  defaultVerbosity: z.union(['text-only', 'essential-tools', 'full-tools'] as const)
    .default('essential-tools').volatile(),
  threadAutoArchiveMinutes: z.union([60, 1440, 4320, 10080] as const)
    .default(1440).volatile(),
  streamUpdateIntervalMs: z.number().step(1).min(250).max(10_000).default(800).volatile(),
  typingIntervalMs: z.number().step(1).min(1_000).max(30_000).default(7_000).volatile(),
  approvalTimeoutMs: z.number().step(1).min(30_000).max(86_400_000).default(600_000).volatile(),
  questionTimeoutMs: z.number().step(1).min(30_000).max(86_400_000).default(1_800_000).volatile(),
  modelSelectOperatorOnly: z.boolean().default(false).volatile(),
  permissionSelectOperatorOnly: z.boolean().default(true).volatile(),
  discordGuidance: z.boolean().default(true).volatile(),
  orchestratorGuardrail: z.boolean().default(true).volatile(),
  fileDelivery: z.object({ enabled: z.boolean().default(true) })
    .default({ enabled: true }).volatile(),
  voiceInput: z.object({ enabled: z.boolean().default(true) })
    .default({ enabled: true }).volatile(),
  terminalNotifications: z.boolean().default(true).volatile(),
  tts: z.object({
    enabled: z.boolean().default(false),
    engine: z.union(['say', 'qwen3']).default('say'),
    voice: z.string().default('Ava (Premium)'),
    lengthCap: z.number().step(1).min(100).max(4000).default(1200),
  }).default({
    enabled: false,
    engine: 'say',
    voice: 'Ava (Premium)',
    lengthCap: 1200,
  }).volatile(),
})

const ID_FIELDS = [
  'allowedGuildIds',
  'memberUserIds',
  'memberRoleIds',
  'administratorUserIds',
  'administratorRoleIds',
  'deniedUserIds',
  'deniedRoleIds',
  'hostOperatorUserIds',
] as const satisfies readonly (keyof DiscordSettings)[]

function normalizeIds(values: readonly string[]): string[] {
  return [...new Set(values.map(value => value.trim()))]
}

export function normalizeDiscordSettings(input: DiscordSettings): DiscordSettings {
  const result: DiscordSettings = { ...input }
  for (const field of ID_FIELDS) {
    result[field] = normalizeIds(input[field])
  }
  // FD-2 (privacy-safe default, ISSUE-9): an absent/undefined field follows
  // the default (on); an explicit boolean is respected; any other PRESENT
  // value is ambiguous and normalizes OFF — never on. The Host schema rejects
  // non-booleans before the adapter sees them, so this is defense in depth.
  const fileDelivery = (input as { fileDelivery?: unknown }).fileDelivery
  const fileDeliveryEnabled = typeof fileDelivery === 'object' && fileDelivery !== null
    ? (fileDelivery as { enabled?: unknown }).enabled
    : fileDelivery
  result.fileDelivery = {
    enabled: fileDeliveryEnabled === undefined
      ? true
      : typeof fileDeliveryEnabled === 'boolean' ? fileDeliveryEnabled : false,
  }
  // Voice input defaults on; only an explicit `false` (same convention as the
  // other QoL booleans) turns it off. Partial/legacy patches stay on.
  const voiceInput = (input as { voiceInput?: unknown }).voiceInput
  const voiceInputEnabled = typeof voiceInput === 'object' && voiceInput !== null
    ? (voiceInput as { enabled?: unknown }).enabled
    : undefined
  result.voiceInput = { enabled: voiceInputEnabled !== false }
  // Defensive against partial/legacy patches: only an explicit true enables
  // the channel-guidance directive (the schema/default keep it on otherwise).
  result.discordGuidance = (input as { discordGuidance?: unknown }).discordGuidance === true
  // Defensive against partial/legacy patches: only an explicit `false` turns
  // the advisory orchestrator guardrail off (default on, ISSUE-8); an absent
  // or ambiguous value follows the default so the directive stays on.
  result.orchestratorGuardrail = (input as { orchestratorGuardrail?: unknown }).orchestratorGuardrail !== false
  // Defensive against partial/legacy patches: only an explicit `false` turns
  // terminal notifications off (default on, ISSUE-4).
  const terminalNotifications = (input as { terminalNotifications?: unknown }).terminalNotifications
  result.terminalNotifications = terminalNotifications !== false
  result.tts = normalizeTtsSettings((input as { tts?: unknown }).tts)
  return result
}

/**
 * Defensive TTS normalizer (ISSUE-7): only an explicit `true` enables the
 * feature; an unknown engine falls back to `say`; a non-string/blank voice
 * follows the default; a non-integer or out-of-range cap follows 1200.
 * Partial/legacy patches (no `tts` object) resolve to the documented
 * default, never to an enabled state.
 */
export function normalizeTtsSettings(input: unknown): TtsSettings {
  const record = typeof input === 'object' && input !== null
    ? (input as Record<string, unknown>)
    : {}
  const engine = record['engine']
  const voice = record['voice']
  const cap = record['lengthCap']
  return {
    enabled: record['enabled'] === true,
    engine: engine === 'say' || engine === 'qwen3' ? engine : 'say',
    voice: typeof voice === 'string' && voice.trim() !== '' ? voice.trim() : 'Ava (Premium)',
    lengthCap: typeof cap === 'number' && Number.isSafeInteger(cap) && cap >= 100 && cap <= 4000
      ? cap
      : 1200,
  }
}

export function validateDiscordSettings(input: DiscordSettings): void {
  for (const field of ID_FIELDS) {
    if (input[field].some(value => !DISCORD_SNOWFLAKE.test(value.trim()))) {
      throw new TypeError(`${field} must contain Discord snowflake IDs`)
    }
  }
  if (!Number.isSafeInteger(input.streamUpdateIntervalMs)
    || input.streamUpdateIntervalMs < 250
    || input.streamUpdateIntervalMs > 10_000) {
    throw new TypeError('streamUpdateIntervalMs must be between 250 and 10000')
  }
  if (!Number.isSafeInteger(input.typingIntervalMs)
    || input.typingIntervalMs < 1_000
    || input.typingIntervalMs > 30_000) {
    throw new TypeError('typingIntervalMs must be between 1000 and 30000')
  }
  for (const field of ['approvalTimeoutMs', 'questionTimeoutMs'] as const) {
    if (!Number.isSafeInteger(input[field]) || input[field] < 30_000 || input[field] > 86_400_000) {
      throw new TypeError(`${field} must be between 30000 and 86400000`)
    }
  }
  if (!THREAD_AUTO_ARCHIVE_OPTIONS.includes(input.threadAutoArchiveMinutes)) {
    throw new TypeError('threadAutoArchiveMinutes must be one of 60, 1440, 4320, 10080')
  }
  const tts = input.tts
  const engines: readonly string[] = ['say', 'qwen3']
  if (!engines.includes(tts.engine)) {
    throw new TypeError('tts.engine must be one of say, qwen3')
  }
  if (typeof tts.voice !== 'string' || tts.voice.trim() === '') {
    throw new TypeError('tts.voice must be a non-empty voice name')
  }
  if (!Number.isSafeInteger(tts.lengthCap) || tts.lengthCap < 100 || tts.lengthCap > 4000) {
    throw new TypeError('tts.lengthCap must be between 100 and 4000')
  }
}

export interface DiscordSettingsSource {
  get(): DiscordSettings
}

/**
 * The 0.1.7 stable config reference: a per-field handle whose `.get()`
 * returns the latest immutable snapshot (probe-verified on 0.1.7-alpha.1 —
 * the reference held since mount flips values without any remount).
 */
interface VolatileField {
  get(): unknown
}

function isVolatileField(value: unknown): value is VolatileField {
  return typeof value === 'object' && value !== null
    && typeof (value as { get?: unknown }).get === 'function'
}

/**
 * Bind the plugin's volatile Config fields into a whole-settings snapshot
 * source. Fields arrive as stable references on the 0.1.7 host; plain values
 * (tests, bare contexts) pass through unchanged. Change notification rides
 * the Host's `settings/document-updated` event, filtered to this adapter's
 * namespace — the entry id equals `DISCORD_SETTINGS_NAMESPACE`, which the
 * cordis patch row fixes.
 */
/**
 * The Host emits `settings/document-updated` (namespace, revision) on every
 * forms revision bump; the event rides no published type declaration, so
 * this face pins the slice we consume.
 */
interface DocumentUpdatedFace {
  on(event: 'settings/document-updated', listener: (ns: unknown, revision: number) => void): () => void
}

export function bindDiscordSettings(
  ctx: Context,
  config: Readonly<Record<string, unknown>>,
  onChange: (value: DiscordSettings) => void,
): DiscordSettingsSource {
  const read = (): DiscordSettings => {
    const raw = {} as Record<string, unknown>
    for (const key of Object.keys(DEFAULT_DISCORD_SETTINGS)) {
      const field = config[key]
      raw[key] = isVolatileField(field) ? field.get() : field
    }
    return normalizeDiscordSettings(raw as unknown as DiscordSettings)
  }
  ;(ctx as unknown as DocumentUpdatedFace).on('settings/document-updated', (ns: unknown) => {
    if (ns === DISCORD_SETTINGS_NAMESPACE) onChange(read())
  })
  return { get: read }
}
