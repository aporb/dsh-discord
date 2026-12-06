import { describe, expect, it } from 'vitest'

import type { DiscordSettings } from '../src/settings.js'
import {
  DEFAULT_DISCORD_SETTINGS,
  DiscordSettingsSchema,
  bindDiscordSettings,
  normalizeDiscordSettings,
  validateDiscordSettings,
} from '../src/settings.js'
import { DISCORD_SETTINGS_NAMESPACE } from '../src/settings-namespace.js'
import { buildDiscordGuidanceText } from '../src/features/discord-guidance.js'

/** Resolve through the schema and unwrap volatile references to plain values. */
function resolveSchema(input: unknown): DiscordSettings {
  const parsed = (DiscordSettingsSchema as unknown as (value: unknown) => Record<string, unknown>)(input)
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(parsed)) {
    out[key] = typeof value === 'object' && value !== null && typeof (value as { get?: unknown }).get === 'function'
      ? (value as { get(): unknown }).get()
      : value
  }
  return out as unknown as DiscordSettings
}

describe('Discord settings', () => {
  it('defaults to a disabled deny-by-default configuration', () => {
    expect(DEFAULT_DISCORD_SETTINGS).toMatchObject({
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
      modelSelectOperatorOnly: false,
      // Stricter than /model by design (16.60): danger-full-access disables
      // sandbox AND approval, so the permission switch gates operators only.
      permissionSelectOperatorOnly: true,
    })
  })

  it('normalizes duplicate Discord snowflakes without changing order', () => {
    expect(normalizeDiscordSettings({
      ...DEFAULT_DISCORD_SETTINGS,
      allowedGuildIds: [' 123456789012345678 ', '123456789012345678'],
      memberRoleIds: ['223456789012345678', '223456789012345678'],
    })).toMatchObject({
      allowedGuildIds: ['123456789012345678'],
      memberRoleIds: ['223456789012345678'],
    })
  })

  it('rejects malformed snowflakes and unsafe timing limits', () => {
    expect(() => { validateDiscordSettings({
      ...DEFAULT_DISCORD_SETTINGS,
      allowedGuildIds: ['not-a-snowflake'],
    }); }).toThrow('allowedGuildIds')

    expect(() => { validateDiscordSettings({
      ...DEFAULT_DISCORD_SETTINGS,
      streamUpdateIntervalMs: 20,
    }); }).toThrow('streamUpdateIntervalMs')
  })

  // Obsolete in the English-only fork: `DiscordSettings` has no language
  // field and the copy table is not selectable.
  // (Was: "follows the DSH language by default and admits only auto/zh/en".)

  it('defaults fileDelivery.enabled to true and preserves an explicit false override', () => {
    // ISSUE-9 / FD-2: present() delivery is the default now that the live C1
    // path is re-verified. An explicit saved false still opts out bit-for-bit;
    // a partial/legacy patch without the nested field follows the schema
    // default (on) and must never silently turn a user's false back on.
    expect(DEFAULT_DISCORD_SETTINGS.fileDelivery).toEqual({ enabled: true })
    expect(resolveSchema({}).fileDelivery).toEqual({ enabled: true })
    expect(resolveSchema({ fileDelivery: { enabled: true } }).fileDelivery).toEqual({ enabled: true })
    expect(resolveSchema({ fileDelivery: { enabled: false } }).fileDelivery).toEqual({ enabled: false })
    expect(normalizeDiscordSettings(DEFAULT_DISCORD_SETTINGS).fileDelivery).toEqual({ enabled: true })
    expect(normalizeDiscordSettings({
      ...DEFAULT_DISCORD_SETTINGS,
      fileDelivery: { enabled: false },
    }).fileDelivery).toEqual({ enabled: false })
    // Legacy/partial: the field is absent (not an explicit false) => on.
    expect(normalizeDiscordSettings({
      ...DEFAULT_DISCORD_SETTINGS,
      fileDelivery: undefined as unknown as DiscordSettings['fileDelivery'],
    }).fileDelivery).toEqual({ enabled: true })
    expect(normalizeDiscordSettings({
      ...DEFAULT_DISCORD_SETTINGS,
      fileDelivery: {} as unknown as DiscordSettings['fileDelivery'],
    }).fileDelivery).toEqual({ enabled: true })
  })

  it('normalizes non-boolean fileDelivery overrides to off for privacy', () => {
    // FD-2: a non-boolean/ambiguous value must never silently enable file
    // egress. Only an absent field follows the on default; every other
    // non-boolean is off. The Host schema rejects non-booleans first — this
    // is defense in depth on the normalizer path.
    for (const raw of ['false', 0, 1, null, 'yes', 2] as const) {
      expect(normalizeDiscordSettings({
        ...DEFAULT_DISCORD_SETTINGS,
        fileDelivery: { enabled: raw } as unknown as DiscordSettings['fileDelivery'],
      }).fileDelivery).toEqual({ enabled: false })
    }
    // The whole nested value being a legacy scalar is equally ambiguous: off.
    expect(normalizeDiscordSettings({
      ...DEFAULT_DISCORD_SETTINGS,
      fileDelivery: 'false' as unknown as DiscordSettings['fileDelivery'],
    }).fileDelivery).toEqual({ enabled: false })
    expect(normalizeDiscordSettings({
      ...DEFAULT_DISCORD_SETTINGS,
      fileDelivery: null as unknown as DiscordSettings['fileDelivery'],
    }).fileDelivery).toEqual({ enabled: false })
  })

  it('includes the present sentence while file delivery is on by default', () => {
    // ISSUE-9 linked behaviour: the guidance section is gated on this setting,
    // so bound Discord prompts gain the present() sentence by default
    // (guidance 441 -> 536 chars). Pinned here with the recorded lengths.
    expect(DEFAULT_DISCORD_SETTINGS.fileDelivery.enabled).toBe(true)
    const defaultText = buildDiscordGuidanceText({
      fileDeliveryEnabled: DEFAULT_DISCORD_SETTINGS.fileDelivery.enabled,
    })
    expect(defaultText).toContain('present')
    expect(defaultText).toHaveLength(536)
    const offText = buildDiscordGuidanceText({ fileDeliveryEnabled: false })
    expect(offText.toLowerCase()).not.toContain('present')
    expect(offText).toHaveLength(441)
  })

  it('keeps an explicit false override through the live bind path', () => {
    // FD-5: the profile patch is consumed through bindDiscordSettings, not
    // only through normalizeDiscordSettings. A saved false must survive the
    // default flip, a missing field follows the default on, and a later live
    // update is observed through the same bound source.
    const listeners: Array<(ns: unknown, revision: number) => void> = []
    const ctx = {
      on: (_event: string, listener: (ns: unknown, revision: number) => void) => {
        listeners.push(listener)
        return () => {}
      },
    }
    const config = {
      ...DEFAULT_DISCORD_SETTINGS,
      fileDelivery: { enabled: false },
    }
    const changes: boolean[] = []
    const source = bindDiscordSettings(ctx as never, config, next => { changes.push(next.fileDelivery.enabled) })
    expect(source.get().fileDelivery).toEqual({ enabled: false })

    // A non-boolean layer value is off through the live path too (FD-2).
    config.fileDelivery = { enabled: 'false' as unknown as boolean }
    expect(source.get().fileDelivery).toEqual({ enabled: false })

    // Explicit true, then a live revision bump flips it without re-binding.
    config.fileDelivery = { enabled: true }
    listeners[0]?.(DISCORD_SETTINGS_NAMESPACE, 1)
    expect(changes).toEqual([true])
    expect(source.get().fileDelivery).toEqual({ enabled: true })

    // The field absent from the profile layer follows the default (on).
    delete (config as { fileDelivery?: { enabled: boolean } }).fileDelivery
    expect(source.get().fileDelivery).toEqual({ enabled: true })
  })

  it('defaults terminalNotifications to true and normalizes an explicit false', () => {
    // ISSUE-4 ships default-on: the user's #1 ask is one ping per terminal
    // state, with the setting as the only off switch this run.
    expect(DEFAULT_DISCORD_SETTINGS.terminalNotifications).toBe(true)
    expect(resolveSchema({}).terminalNotifications).toBe(true)
    expect(resolveSchema({ terminalNotifications: false }).terminalNotifications).toBe(false)
    expect(normalizeDiscordSettings({
      ...DEFAULT_DISCORD_SETTINGS,
      terminalNotifications: false,
    }).terminalNotifications).toBe(false)
    // A partial/legacy patch without the field normalizes to the default on.
    expect(normalizeDiscordSettings({
      ...DEFAULT_DISCORD_SETTINGS,
      terminalNotifications: undefined as unknown as boolean,
    }).terminalNotifications).toBe(true)
    expect(normalizeDiscordSettings({
      ...DEFAULT_DISCORD_SETTINGS,
      terminalNotifications: 'yes' as unknown as boolean,
    }).terminalNotifications).toBe(true)
  })

  it('defaults voiceInput.enabled to true and normalizes an explicit false', () => {
    // ISSUE-6 / #10: voice notes are transcribed by default; only an explicit
    // false (profile patch + reload) turns voice input off.
    expect(DEFAULT_DISCORD_SETTINGS.voiceInput).toEqual({ enabled: true })
    expect(resolveSchema({}).voiceInput).toEqual({ enabled: true })
    expect(resolveSchema({ voiceInput: { enabled: false } }).voiceInput).toEqual({ enabled: false })
    expect(normalizeDiscordSettings(DEFAULT_DISCORD_SETTINGS).voiceInput).toEqual({ enabled: true })
    expect(normalizeDiscordSettings({
      ...DEFAULT_DISCORD_SETTINGS,
      voiceInput: { enabled: false },
    }).voiceInput).toEqual({ enabled: false })
    // Partial/legacy patches without the field default on.
    expect(normalizeDiscordSettings({
      ...DEFAULT_DISCORD_SETTINGS,
      voiceInput: undefined as unknown as DiscordSettings['voiceInput'],
    }).voiceInput).toEqual({ enabled: true })
    expect(normalizeDiscordSettings({
      ...DEFAULT_DISCORD_SETTINGS,
      voiceInput: {} as unknown as DiscordSettings['voiceInput'],
    }).voiceInput).toEqual({ enabled: true })
  })

  it('defaults the permission switch to Host operators and admits the loosened flip', () => {
    const resolve = resolveSchema
    expect(resolve({}).permissionSelectOperatorOnly).toBe(true)
    expect(resolve({ permissionSelectOperatorOnly: false }).permissionSelectOperatorOnly).toBe(false)
  })

  it('defaults discordGuidance to true and normalizes an explicit false', () => {
    // ISSUE-3: the Discord channel directive is on by default; only an
    // explicit false (profile patch + reload) turns it off.
    expect(DEFAULT_DISCORD_SETTINGS.discordGuidance).toBe(true)
    expect(resolveSchema({}).discordGuidance).toBe(true)
    expect(resolveSchema({ discordGuidance: false }).discordGuidance).toBe(false)
    expect(normalizeDiscordSettings({
      ...DEFAULT_DISCORD_SETTINGS,
      discordGuidance: false,
    }).discordGuidance).toBe(false)
    expect(normalizeDiscordSettings(DEFAULT_DISCORD_SETTINGS).discordGuidance).toBe(true)
  })

  it('defaults orchestratorGuardrail to true and normalizes an explicit false or partial patch', () => {
    // ISSUE-8 / #12: the advisory single-orchestrator guardrail is on by
    // default; only an explicit false (profile patch + reload) turns it off.
    expect(DEFAULT_DISCORD_SETTINGS.orchestratorGuardrail).toBe(true)
    expect(resolveSchema({}).orchestratorGuardrail).toBe(true)
    expect(resolveSchema({ orchestratorGuardrail: false }).orchestratorGuardrail).toBe(false)
    expect(normalizeDiscordSettings({
      ...DEFAULT_DISCORD_SETTINGS,
      orchestratorGuardrail: false,
    }).orchestratorGuardrail).toBe(false)
    // A partial/legacy patch without the field follows the default (on); an
    // ambiguous value must never silently disable the directive either.
    expect(normalizeDiscordSettings({
      ...DEFAULT_DISCORD_SETTINGS,
      orchestratorGuardrail: undefined as unknown as boolean,
    }).orchestratorGuardrail).toBe(true)
    expect(normalizeDiscordSettings({
      ...DEFAULT_DISCORD_SETTINGS,
      orchestratorGuardrail: 'no' as unknown as boolean,
    }).orchestratorGuardrail).toBe(true)
  })
})

describe('TTS settings (ISSUE-7 / #11)', () => {
  it('defaults tts off with engine say, voice Ava (Premium), and lengthCap 1200; normalizes partial/legacy patches', () => {
    const defaults = { enabled: false, engine: 'say', voice: 'Ava (Premium)', lengthCap: 1200 }
    expect(DEFAULT_DISCORD_SETTINGS.tts).toEqual(defaults)
    expect(resolveSchema({}).tts).toEqual(defaults)
    expect(resolveSchema({ tts: {} }).tts).toEqual(defaults)
    expect(resolveSchema({
      tts: { enabled: true, engine: 'qwen3', voice: 'Daniel (English (UK))', lengthCap: 500 },
    }).tts).toEqual({ enabled: true, engine: 'qwen3', voice: 'Daniel (English (UK))', lengthCap: 500 })
    expect(normalizeDiscordSettings(DEFAULT_DISCORD_SETTINGS).tts).toEqual(defaults)
    // Partial/legacy patches: absent or empty objects follow the defaults.
    expect(normalizeDiscordSettings({
      ...DEFAULT_DISCORD_SETTINGS,
      tts: undefined as unknown as DiscordSettings['tts'],
    }).tts).toEqual(defaults)
    expect(normalizeDiscordSettings({
      ...DEFAULT_DISCORD_SETTINGS,
      tts: {} as unknown as DiscordSettings['tts'],
    }).tts).toEqual(defaults)
    // Defensive normalization: only explicit `true` enables; unknown engine,
    // blank voice and out-of-range cap follow the documented defaults.
    expect(normalizeDiscordSettings({
      ...DEFAULT_DISCORD_SETTINGS,
      tts: {
        enabled: 'true',
        engine: 'bogus',
        voice: '   ',
        lengthCap: 99,
      } as unknown as DiscordSettings['tts'],
    }).tts).toEqual(defaults)
    expect(normalizeDiscordSettings({
      ...DEFAULT_DISCORD_SETTINGS,
      tts: { enabled: true, engine: 'say', voice: ' Daniel ', lengthCap: 4000 },
    }).tts).toEqual({ enabled: true, engine: 'say', voice: 'Daniel', lengthCap: 4000 })
  })

  it('validates the tts engine, voice, and lengthCap like sibling fields', () => {
    expect(() => { validateDiscordSettings({
      ...DEFAULT_DISCORD_SETTINGS,
      tts: { ...DEFAULT_DISCORD_SETTINGS.tts, lengthCap: 99 },
    }); }).toThrow('tts.lengthCap')
    expect(() => { validateDiscordSettings({
      ...DEFAULT_DISCORD_SETTINGS,
      tts: { ...DEFAULT_DISCORD_SETTINGS.tts, lengthCap: 4_001 },
    }); }).toThrow('tts.lengthCap')
    expect(() => { validateDiscordSettings({
      ...DEFAULT_DISCORD_SETTINGS,
      tts: { ...DEFAULT_DISCORD_SETTINGS.tts, engine: 'cloud' as 'say' },
    }); }).toThrow('tts.engine')
    expect(() => { validateDiscordSettings({
      ...DEFAULT_DISCORD_SETTINGS,
      tts: { ...DEFAULT_DISCORD_SETTINGS.tts, voice: '  ' },
    }); }).toThrow('tts.voice')
    expect(() => { validateDiscordSettings(DEFAULT_DISCORD_SETTINGS); }).not.toThrow()
  })
})
