/**
 * Question rendering tests (14.1): a pending question batch renders as one
 * string select per question — multi-select semantics via Discord min/max
 * values — with opaque registry custom_ids. Labels, question ids, and rpc
 * data never ride the wire. A Submit button exists only when the action-row
 * budget allows; a full five-question batch auto-submits on completion.
 */

import { describe, expect, it } from 'vitest'

import { createComponentRegistry, type ComponentRegistry } from '../src/discord/components.js'
import type { QuestionBatch } from '../src/features/question-store.js'
import { DISCORD_SUPPRESS_NOTIFICATIONS_FLAG } from '../src/policy/disclosure.js'
import {
  CUSTOM_ANSWER_VALUE,
  renderQuestionControls,
  type QuestionSelectComponent,
} from '../src/features/question-view.js'

function batch(overrides: Partial<QuestionBatch> = {}): QuestionBatch {
  return {
    questionRpcId: 'qrpc-MARKER-rpc',
    sessionId: 'sess-MARKER-session',
    threadId: 'thread-MARKER-thread',
    requestId: 'req-MARKER-request',
    actorUserId: 'user-owner',
    expiresAtMs: 60_000,
    questions: [
      { id: 'q1', question: 'Which database?', options: [{ label: 'Postgres' }, { label: 'SQLite' }], multiSelect: false },
      { id: 'q2', question: 'Which languages?', options: [{ label: 'TypeScript' }, { label: 'Rust' }], multiSelect: true },
    ],
    ...overrides,
  }
}

function setup() {
  let n = 0
  const registry: ComponentRegistry = createComponentRegistry({ idFactory: () => {
    n += 1
    return `opaque-${String(n)}`
  } })
  return { registry }
}

describe('question controls rendering', () => {
  it('renders one select per question with multi-select min/max semantics', () => {
    const { registry } = setup()
    const view = renderQuestionControls({ registry, batch: batch() })

    const selects = view.components.flatMap(row => row.components).filter((component): component is QuestionSelectComponent => component.type === 3)
    expect(selects).toHaveLength(2)

    const [single, multi] = selects
    expect(single?.min_values).toBe(1)
    expect(single?.max_values).toBe(1)
    expect(multi?.min_values).toBe(1)
    // two offered labels plus the trailing "Other…" custom affordance
    expect(multi?.max_values).toBe(3)

    const options = single?.options ?? []
    expect(options.map(option => option.label)).toEqual(['Postgres', 'SQLite', expect.stringMatching(/^Other/u)])
    expect(options.slice(0, 2).map(option => option.value)).toEqual(['Postgres', 'SQLite'])
  })

  it('renders a free-text question as a single Type-your-answer select (16.108)', () => {
    const { registry } = setup()
    const view = renderQuestionControls({
      registry,
      batch: batch({
        questions: [{ id: 'q1', question: 'What is your favorite color?', options: undefined, multiSelect: false }],
      }),
    })

    const select = view.components.flatMap(row => row.components).find((component): component is QuestionSelectComponent => component.type === 3)
    expect(select).toBeDefined()
    if (select === undefined) return
    expect(select.type).toBe(3)
    expect(select.min_values).toBe(1)
    expect(select.max_values).toBe(1)
    // The ONLY option is the custom affordance — picking it opens the modal.
    expect(select.options).toHaveLength(1)
    expect(select.options[0]).toMatchObject({ label: 'Type your answer', value: CUSTOM_ANSWER_VALUE })
  })

  it('fits a 24-option question with the reserved custom entry in Discord’s 25 slots', () => {
    const { registry } = setup()
    const view = renderQuestionControls({
      registry,
      batch: batch({
        questions: [{
          id: 'q1',
          question: 'Pick',
          options: Array.from({ length: 24 }, (_, index) => ({ label: `option-${String(index)}` })),
          multiSelect: false,
        }],
      }),
    })

    const select = view.components.flatMap(row => row.components).find((component): component is QuestionSelectComponent => component.type === 3)
    expect(select).toBeDefined()
    if (select === undefined) return
    // 24 host options + 1 trailing custom entry = exactly Discord's cap.
    expect(select.options).toHaveLength(25)
    expect(select.options.at(-1)?.value).toBe(CUSTOM_ANSWER_VALUE)
  })

  it('carries option descriptions into the select options', () => {
    const { registry } = setup()
    const view = renderQuestionControls({
      registry,
      batch: batch({
        questions: [{
          id: 'q1',
          question: 'Deploy?',
          options: [{ label: 'Now', description: 'minutes from now' }],
          multiSelect: false,
        }],
      }),
    })

    const select = view.components.flatMap(row => row.components).find((component): component is QuestionSelectComponent => component.type === 3)
    expect(select?.options).toHaveLength(2)
    const [now, other] = select?.options ?? []
    expect(now).toEqual({ label: 'Now', value: 'Now', description: 'minutes from now' })
    expect(other?.value).toBe('__custom__')
    expect(other?.label.startsWith('Other')).toBe(true)
  })

  it('keeps rpc, session, request, and question data out of the custom_ids', () => {
    const { registry } = setup()
    const view = renderQuestionControls({ registry, batch: batch() })

    for (const component of view.components.flatMap(row => row.components)) {
      expect(component.custom_id).toMatch(/^dc:[A-Za-z0-9-]+$/u)
      expect(component.custom_id).not.toContain('MARKER')
      expect(component.custom_id).not.toContain('Postgres')
    }
  })

  it('round-trips the select through the registry to the question identity', () => {
    const { registry } = setup()
    const view = renderQuestionControls({ registry, batch: batch() })

    const firstSelect = view.components[0]?.components[0]
    const resolution = registry.resolve(firstSelect?.custom_id ?? '', 0)
    expect(resolution).toEqual({
      found: true,
      context: { questionRpcId: 'qrpc-MARKER-rpc', action: 'select', questionId: 'q1', expiresAtMs: 60_000 },
    })
  })

  it('includes a Submit button when the row budget allows', () => {
    const { registry } = setup()
    const view = renderQuestionControls({ registry, batch: batch() })

    const buttons = view.components.flatMap(row => row.components).filter(component => component.type === 2)
    expect(buttons.map(button => button.label)).toEqual(['Submit answers'])

    const submit = buttons[0]
    const resolution = registry.resolve(submit?.custom_id ?? '', 0)
    expect(resolution).toEqual({
      found: true,
      context: { questionRpcId: 'qrpc-MARKER-rpc', action: 'submit', expiresAtMs: 60_000 },
    })
  })

  it('omits the Submit button for a full five-question batch', () => {
    const { registry } = setup()
    const view = renderQuestionControls({
      registry,
      batch: batch({
        questions: Array.from({ length: 5 }, (_, index) => ({
          id: `q${String(index)}`,
          question: `Q${String(index)}`,
          options: [{ label: 'yes' }, { label: 'no' }],
          multiSelect: false,
        })),
      }),
    })

    const rows = view.components
    expect(rows).toHaveLength(5)
    expect(view.components.flatMap(row => row.components).filter(component => component.type === 2)).toHaveLength(0)
  })
})

describe('question controls notification mode (ISSUE-4)', () => {
  const INVOKER = '111111111111111111'

  it('unsuppresses the ask and mentions the invoker when notifications are enabled', () => {
    const { registry } = setup()
    const view = renderQuestionControls({ registry, batch: batch(), notify: { enabled: true, invokerId: INVOKER } })
    expect(view.flags).toBe(0)
    expect(view.allowed_mentions).toEqual({ parse: ['users'] })
    expect(view.content.endsWith(`<@${INVOKER}>`)).toBe(true)
    expect(view.content.match(/<@/gu)).toHaveLength(1)
    // Selects/buttons are unchanged; only the message class posture changes.
    const selects = view.components.flatMap(row => row.components).filter(component => component.type === 3)
    expect(selects).toHaveLength(2)

    const { registry: registry2 } = setup()
    const anonymous = renderQuestionControls({ registry: registry2, batch: batch(), notify: { enabled: true } })
    expect(anonymous.flags).toBe(0)
    expect(anonymous.allowed_mentions).toEqual({ parse: [] })
    expect(anonymous.content).not.toContain('<@')
  })

  it('keeps the ask payload byte-identical when notifications are off', () => {
    const { registry: baselineRegistry } = setup()
    const baseline = renderQuestionControls({ registry: baselineRegistry, batch: batch() })
    const { registry: disabledRegistry } = setup()
    const disabled = renderQuestionControls({
      registry: disabledRegistry,
      batch: batch(),
      notify: { enabled: false, invokerId: INVOKER },
    })
    expect(disabled).toEqual(baseline)
    expect(disabled.flags).toBe(DISCORD_SUPPRESS_NOTIFICATIONS_FLAG)
    expect('allowed_mentions' in disabled).toBe(false)
  })
})
