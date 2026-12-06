/**
 * Terminal notification planning (ISSUE-4): exactly one unsuppressed message
 * per terminal state, plus the one mention-bearing message class. This module
 * owns the only `allowed_mentions: {parse:['users']}` decision in the adapter:
 *
 * - setting off -> undefined (callers then send today's silent payload);
 * - invoker absent/invalid -> no mention, `parse: []` (Web-origin turn);
 * - every dynamic part is mention-neutralized BEFORE the deliberate mention
 *   is appended, and the mention id is a validated Discord snowflake;
 * - `flags: 0` (unsuppressed) only for this message class.
 */

import { describe, expect, it } from 'vitest'

import { createCopy } from '../src/i18n.js'
import { invokerMention, planTerminalNotification } from '../src/features/terminal-notify.js'
import { suppressMentionSyntax } from '../src/policy/suppress.js'

const USER = '111111111111111111'
const OTHER = '999999999999999999'
const copy = createCopy()

type PlanOverrides =
  Omit<Partial<Parameters<typeof planTerminalNotification>[0]>, 'invokerId'>
  & { invokerId?: string | undefined }

function plan(overrides: PlanOverrides = {}) {
  const invokerId = 'invokerId' in overrides ? overrides.invokerId : USER
  const { invokerId: _ignored, ...rest } = overrides
  return planTerminalNotification({
    kind: 'turn-completed',
    enabled: true,
    copy,
    ...(invokerId === undefined ? {} : { invokerId }),
    ...rest,
  })
}

describe('terminal notification planner', () => {
  it('plans exactly one unsuppressed completion message with one invoker mention', () => {
    const notification = plan()
    expect(notification).toBeDefined()
    expect(notification?.flags).toBe(0)
    expect(notification?.content).toContain(copy.notifyTurnCompleted)
    expect(notification?.content.match(/<@!?\d{17,20}>/gu)).toHaveLength(1)
    expect(notification?.content.endsWith(`<@${USER}>`)).toBe(true)
    expect(notification?.allowed_mentions).toEqual({ parse: ['users'] })
    expect(notification?.invokerId).toBe(USER)
    // The approval/question kinds plan their own one-liners too.
    expect(plan({ kind: 'approval-pending' })?.content).toContain(copy.notifyApprovalPending)
    expect(plan({ kind: 'question-pending' })?.content).toContain(copy.notifyQuestionPending)
  })

  it('plans one unsuppressed failure line and neutralizes the reason before the mention', () => {
    const reason = `model died @everyone <@${OTHER}> <#123456789012345678>`
    const notification = plan({ kind: 'turn-failed', reason })
    expect(notification).toBeDefined()
    expect(notification?.flags).toBe(0)
    expect(notification?.content).toContain(copy.notifyTurnFailed(suppressMentionSyntax(reason)))
    expect(notification?.content).not.toContain('@everyone')
    expect(notification?.content).not.toContain(`<@${OTHER}>`)
    expect(notification?.content).not.toContain('<#123456789012345678>')
    // The one deliberate mention is appended after the neutralized reason.
    expect(notification?.content.endsWith(`<@${USER}>`)).toBe(true)
    expect(notification?.content.match(/<@!?\d{17,20}>/gu)).toHaveLength(1)
    expect(notification?.allowed_mentions).toEqual({ parse: ['users'] })
  })

  it('omits the mention and keeps parse empty when the invoker is unknown (Web-origin turn)', () => {
    const notification = plan({ invokerId: undefined })
    expect(notification).toBeDefined()
    expect(notification?.flags).toBe(0)
    expect(notification?.content).not.toContain('<@')
    expect(notification?.allowed_mentions).toEqual({ parse: [] })
    expect(notification?.invokerId).toBeUndefined()
  })

  it('returns undefined when terminalNotifications is off (flag-off parity)', () => {
    for (const kind of ['turn-completed', 'turn-failed', 'approval-pending', 'question-pending'] as const) {
      expect(planTerminalNotification({ kind, enabled: false, invokerId: USER, copy })).toBeUndefined()
      expect(planTerminalNotification({ kind, enabled: false, copy })).toBeUndefined()
    }
  })

  it('never emits a malformed mention for a non-snowflake invoker id', () => {
    for (const invokerId of ['not-a-snowflake', '123', `<@${USER}>`, '111111111111111111111111', '']) {
      expect(invokerMention(invokerId)).toBe('')
      const notification = plan({ invokerId })
      expect(notification?.allowed_mentions).toEqual({ parse: [] })
      expect(notification?.content).not.toContain('<@')
      expect(notification?.invokerId).toBeUndefined()
    }
    expect(invokerMention(USER)).toBe(`<@${USER}>`)
  })

  it('uses parse:["users"] only when a mention is present', () => {
    expect(plan({ invokerId: USER })?.allowed_mentions).toEqual({ parse: ['users'] })
    expect(plan({ invokerId: undefined })?.allowed_mentions).toEqual({ parse: [] })
    // A failure without an invoker is still one unsuppressed line, no parse.
    const failure = plan({ kind: 'turn-failed', reason: 'boom', invokerId: undefined })
    expect(failure?.flags).toBe(0)
    expect(failure?.allowed_mentions).toEqual({ parse: [] })
  })
})
