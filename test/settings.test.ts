import { describe, expect, it } from 'vitest'

import type { DiscordSettings } from '../src/settings.js'
import {
  DEFAULT_DISCORD_SETTINGS,
  DiscordSettingsSchema,
  normalizeDiscordSettings,
  validateDiscordSettings,
} from '../src/settings.js'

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

  it('defaults fileDelivery.enabled to false and normalizes a partial patch', () => {
    // ISSUE-2 ships default-off: no present() file ever leaves the machine
    // until a profile patch + reload opts in.
    expect(DEFAULT_DISCORD_SETTINGS.fileDelivery).toEqual({ enabled: false })
    expect(resolveSchema({}).fileDelivery).toEqual({ enabled: false })
    expect(resolveSchema({ fileDelivery: { enabled: true } }).fileDelivery).toEqual({ enabled: true })
    expect(normalizeDiscordSettings({
      ...DEFAULT_DISCORD_SETTINGS,
      fileDelivery: { enabled: true },
    }).fileDelivery).toEqual({ enabled: true })
    // A legacy/partial patch without the nested field normalizes to off.
    const legacy = normalizeDiscordSettings({
      ...DEFAULT_DISCORD_SETTINGS,
      fileDelivery: undefined as unknown as DiscordSettings['fileDelivery'],
    })
    expect(legacy.fileDelivery).toEqual({ enabled: false })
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
})
