/**
 * Terminal notification planning (ISSUE-4, default on).
 *
 * Exactly one unsuppressed Discord message per terminal state: a turn that
 * finished or failed, an approval pending, a question pending. This module is
 * the single place in the adapter allowed to relax mention parsing
 * (`parse: ['users']`) — and only for that message class, only for a
 * validated Discord snowflake invoker. Every dynamic part is
 * mention-neutralized BEFORE the deliberate mention is appended, and the
 * mention id never reaches the wire unvalidated.
 *
 * `enabled: false` returns `undefined` so every caller keeps today's silent
 * bytes (flag-off parity); stream edits, final answers, tool rows and titles
 * never pass through here — they stay suppressed (`src/stream/outbound.ts`).
 */

import type { CopyTable } from '../i18n.js'
import { suppressMentionSyntax } from '../policy/suppress.js'

export type TerminalEventKind = 'turn-completed' | 'turn-failed' | 'approval-pending' | 'question-pending'

export interface TerminalNotification {
  content: string
  /** 0 = not suppressed (this message class only). */
  flags: number
  /** `{parse:['users']}` iff a validated mention is present; `{parse:[]}` otherwise. */
  allowed_mentions: { parse: string[] }
  invokerId?: string
}

export interface TerminalNotifyInput {
  kind: TerminalEventKind
  enabled: boolean
  /** Validated here; invalid/absent => no mention and `parse: []`. */
  invokerId?: string
  /** Failure detail, neutralized + truncated here before it reaches copy. */
  reason?: string
  copy: CopyTable
}

const DISCORD_SNOWFLAKE = /^\d{17,20}$/u
/** The provider failure text is untrusted and unbounded; the line is not. */
const REASON_MAX = 300

/** `<@id>` for a valid Discord snowflake, '' otherwise (the only mention formatter). */
export function invokerMention(userId: string | undefined): string {
  return typeof userId === 'string' && DISCORD_SNOWFLAKE.test(userId) ? `<@${userId}>` : ''
}

function neutralizedReason(reason: string | undefined): string {
  if (reason === undefined) return ''
  const neutralized = suppressMentionSyntax(reason)
  return neutralized.length <= REASON_MAX ? neutralized : `${neutralized.slice(0, REASON_MAX)}…`
}

/** Plans the one unsuppressed message for a terminal/ask event; undefined when disabled. */
export function planTerminalNotification(input: TerminalNotifyInput): TerminalNotification | undefined {
  if (!input.enabled) return undefined
  const validatedInvoker = invokerMention(input.invokerId) === '' ? undefined : input.invokerId
  const mention = validatedInvoker === undefined ? '' : input.copy.notifyMention(validatedInvoker)
  let base: string
  switch (input.kind) {
    case 'turn-completed':
      base = input.copy.notifyTurnCompleted
      break
    case 'turn-failed':
      base = input.copy.notifyTurnFailed(neutralizedReason(input.reason))
      break
    case 'approval-pending':
      base = input.copy.notifyApprovalPending
      break
    case 'question-pending':
      base = input.copy.notifyQuestionPending
      break
  }
  // The mention is appended AFTER the neutralized content, and only when the
  // invoker id validated (so it is the one deliberate, resolvable mention).
  const content = mention === '' ? base : `${base} ${mention}`
  return {
    content,
    flags: 0,
    allowed_mentions: { parse: mention === '' ? [] : ['users'] },
    ...(validatedInvoker === undefined ? {} : { invokerId: validatedInvoker }),
  }
}
