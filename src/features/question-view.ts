/**
 * Question control rendering (design.md §8, task 14.1). One pending ask()
 * batch renders as one string select per question — Discord's min/max values
 * carry the multi-select semantics — plus a Submit button when the five-row
 * budget allows (a full batch auto-submits when its last answer lands). Every
 * custom_id is an opaque registry key: rpc ids, question ids, session, and
 * labels never ride the Discord wire. Option values are the host's own
 * labels, validated against the batch before any answer is recorded.
 */

import type { ComponentRegistry } from '../discord/components.js'
import { DISCORD_SUPPRESS_NOTIFICATIONS_FLAG } from '../policy/disclosure.js'
import { suppressMentionSyntax } from '../policy/suppress.js'
import { invokerMention } from './terminal-notify.js'
import {
  MAX_CUSTOM_LENGTH,
  MAX_LABEL_LENGTH,
  type QuestionBatch,
  type QuestionItemView,
} from './question-store.js'

/** Discord interactive-component ids (action row = 1, button = 2, string select = 3). */
const ACTION_ROW = 1
const BUTTON = 2
const STRING_SELECT = 3
const BUTTON_STYLE_PRIMARY = 1

/** The reserved select value that routes a question to the custom-text modal. */
export const CUSTOM_ANSWER_VALUE = '__custom__'

/**
 * Discord caps one message at five action rows. A batch of five selects
 * fills the cap and cannot carry a dedicated Submit button, so the routing
 * layer auto-submits that batch when its last answer lands — this shared
 * predicate is the single source of truth for both sides.
 */
export const SUBMIT_ROW_QUESTION_CAPACITY = 5

export function hasDedicatedSubmitRow(questionCount: number): boolean {
  return questionCount < SUBMIT_ROW_QUESTION_CAPACITY
}

export interface QuestionViewInput {
  registry: ComponentRegistry
  batch: QuestionBatch
  /**
   * Terminal-notification posture (ISSUE-4): when enabled the ask is
   * unsuppressed and mentions the resolved invoker; absent/off keeps today's
   * silent payload byte-identical.
   */
  notify?: { enabled: boolean; invokerId?: string } | undefined
}

export interface QuestionSelectComponent {
  type: typeof STRING_SELECT
  custom_id: string
  options: Array<{ label: string; value: string; description?: string | undefined }>
  min_values: number
  max_values: number
  placeholder?: string | undefined
}

export interface QuestionButtonComponent {
  type: typeof BUTTON
  style: typeof BUTTON_STYLE_PRIMARY
  label: string
  custom_id: string
}

export interface QuestionRow {
  type: typeof ACTION_ROW
  components: Array<QuestionSelectComponent | QuestionButtonComponent>
}

export interface QuestionViewPayload {
  content: string
  /** 0 when the notification mode is on; the suppression flag otherwise. */
  flags: number
  /**
   * Present only in notification mode: `parse:['users']` iff the invoker
   * mention validated, `parse:[]` otherwise. Absent = today's payload.
   */
  allowed_mentions?: { parse: string[] }
  components: QuestionRow[]
}

function boundedQuestionText(text: string): string {
  const neutralized = suppressMentionSyntax(text)
  return neutralized.length <= MAX_LABEL_LENGTH ? neutralized : `${neutralized.slice(0, MAX_LABEL_LENGTH)}…`
}

function selectFor(registry: ComponentRegistry, batch: QuestionBatch, question: QuestionItemView): QuestionSelectComponent {
  const hostOptions = (question.options ?? []).map(option => ({
    label: option.label,
    value: option.label,
    ...(option.description === undefined ? {} : { description: option.description }),
  }))
  // A free-text question (no options) renders as a single-option select whose
  // only entry is the custom affordance — picking it opens the text modal
  // (16.108). Option-bearing questions keep the trailing "Other…" entry.
  const options = hostOptions.length === 0
    ? [{ label: 'Type your answer', value: CUSTOM_ANSWER_VALUE }]
    : [...hostOptions, { label: `Other — tell us in your own words`, value: CUSTOM_ANSWER_VALUE }]
  return {
    type: STRING_SELECT,
    custom_id: registry.register({
      questionRpcId: batch.questionRpcId,
      action: 'select',
      questionId: question.id,
      expiresAtMs: batch.expiresAtMs,
    }),
    options,
    min_values: 1,
    max_values: question.multiSelect ? Math.min(options.length, 25) : 1,
    ...(question.header === undefined ? {} : { placeholder: boundedQuestionText(question.header) }),
  }
}

/**
 * Render one pending question batch. Selects carry a trailing "Other…"
 * option (value `__custom__`) whose selection opens the custom-text modal —
 * see question-routing's modal flow. Registry contexts expose
 * `{ questionRpcId, action: 'select' | 'submit', questionId?, expiresAtMs }`.
 */
export function renderQuestionControls(input: QuestionViewInput): QuestionViewPayload {
  const { registry, batch } = input
  const rows: QuestionRow[] = batch.questions.map(question => ({
    type: ACTION_ROW,
    components: [selectFor(registry, batch, question)],
  }))

  if (hasDedicatedSubmitRow(batch.questions.length)) {
    rows.push({
      type: ACTION_ROW,
      components: [{
        type: BUTTON,
        style: BUTTON_STYLE_PRIMARY,
        label: 'Submit answers',
        custom_id: registry.register({
          questionRpcId: batch.questionRpcId,
          action: 'submit',
          expiresAtMs: batch.expiresAtMs,
        }),
      }],
    })
  }

  const header = batch.questions.length === 1
    ? boundedQuestionText(batch.questions[0]?.question ?? 'Questions')
    : `${String(batch.questions.length)} questions need answers`
  const baseContent = `${header} (answers stay editable until you submit; custom text up to ${String(MAX_CUSTOM_LENGTH)} characters)`
  const notificationsOn = input.notify?.enabled === true
  // The ask pings the invoker before the deadline (ISSUE-4); every other
  // question payload stays silent with the same components.
  const mention = notificationsOn ? invokerMention(input.notify?.invokerId) : ''
  const content = mention === '' ? baseContent : `${baseContent} ${mention}`
  return {
    content,
    flags: notificationsOn ? 0 : DISCORD_SUPPRESS_NOTIFICATIONS_FLAG,
    ...(notificationsOn ? { allowed_mentions: { parse: mention === '' ? [] : ['users'] } } : {}),
    components: rows,
  }
}
