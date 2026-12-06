import { describe, expect, it } from 'vitest'

import {
  createSettingsDraft,
  presentAdapterStatus,
  presentCredentialStatus,
  serializeIdList,
} from '../src/client/settings-model.js'
import type { AdapterStatusView } from '../src/features/adapter-status.js'

describe('settings card model', () => {
  it('never includes a stored credential value in its public status', () => {
    expect(presentCredentialStatus({ configured: true, writable: true, source: 'file' }))
      .toEqual({ label: 'Configured', writable: true, source: 'file' })
  })

  it('parses newline-delimited Discord IDs into a detached draft', () => {
    expect(createSettingsDraft({
      enabled: true,
      allowedGuildIds: ['123456789012345678'],
    })).toMatchObject({
      enabled: true,
      allowedGuildIds: '123456789012345678',
    })
    expect(serializeIdList('123456789012345678\n 223456789012345678 '))
      .toEqual(['123456789012345678', '223456789012345678'])
  })

  it('carries the default-on fileDelivery value into the card draft and never flips an explicit override', () => {
    // ISSUE-9 / FD-2: the card has no control for fileDelivery, so the draft
    // carry only has to show the effective default (on) and preserve a saved
    // false. The card save path writes staged fields only (card-form plan()),
    // so this carry cannot flip the setting.
    const defaults = createSettingsDraft({}) as unknown as Record<string, unknown>
    expect(defaults['fileDelivery']).toEqual({ enabled: true })
    const override = createSettingsDraft({ fileDelivery: { enabled: false } }) as unknown as Record<string, unknown>
    expect(override['fileDelivery']).toEqual({ enabled: false })
  })
})

describe('adapter status presentation (2.3)', () => {
  it('presents a healthy connection without an action affordance', () => {
    const view: AdapterStatusView = { token: 'configured', connection: 'connected' }
    expect(presentAdapterStatus(view)).toEqual({
      connectionKey: 'discordStatusConnected',
      hintKey: undefined,
      actionable: false,
      tokenConfigured: true,
    })
  })

  it('presents an invalid token with its actionable hint key', () => {
    const view: AdapterStatusView = { token: 'configured', connection: 'invalid-token', hint: 'token-rejected' }
    expect(presentAdapterStatus(view)).toEqual({
      connectionKey: 'discordStatusInvalidToken',
      hintKey: 'discordHintTokenRejected',
      actionable: true,
      tokenConfigured: true,
    })
  })

  it('presents blocked intents and blocked channel permissions with their hints', () => {
    expect(presentAdapterStatus({ token: 'configured', connection: 'intents-blocked', hint: 'enable-intents' }))
      .toMatchObject({ hintKey: 'discordHintEnableIntents', actionable: true })
    expect(presentAdapterStatus({
      token: 'configured',
      connection: 'permissions-blocked',
      hint: 'channel-permissions',
    }))
      .toMatchObject({ hintKey: 'discordHintChannelPermissions', actionable: true })
  })

  it('asks for a token when the reference is unconfigured', () => {
    expect(presentAdapterStatus({ token: 'unconfigured', connection: 'disconnected', hint: 'configure-token' }))
      .toEqual({
        connectionKey: 'discordStatusDisconnected',
        hintKey: 'discordHintConfigureToken',
        actionable: true,
        tokenConfigured: false,
      })
  })

  it('maps every connection condition to a locale key the card can render', () => {
    const connections = [
      'connected',
      'connecting',
      'disconnected',
      'invalid-token',
      'intents-blocked',
      'permissions-blocked',
    ] as const
    for (const connection of connections) {
      const view: AdapterStatusView = { token: 'configured', connection }
      expect(presentAdapterStatus(view).connectionKey.startsWith('discordStatus')).toBe(true)
    }
  })
})

describe('settings card model: tts carry (ISSUE-7)', () => {
  it('carries the default-off tts object into the card draft with no control path', () => {
    // The card has no TTS control this run: the carry only has to display the
    // truthful effective default (off / say / Ava (Premium) / 1200) and
    // preserve a saved override, exactly like fileDelivery.
    const defaults = createSettingsDraft({}) as unknown as Record<string, unknown>
    expect(defaults['tts']).toEqual({ enabled: false, engine: 'say', voice: 'Ava (Premium)', lengthCap: 1200 })
    const override = createSettingsDraft({
      tts: { enabled: true, engine: 'qwen3', voice: 'Daniel', lengthCap: 500 },
    }) as unknown as Record<string, unknown>
    expect(override['tts']).toEqual({ enabled: true, engine: 'qwen3', voice: 'Daniel', lengthCap: 500 })
  })
})
