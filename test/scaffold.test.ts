import { describe, expect, it, vi } from 'vitest'

import { apply, name } from '../src/index.js'
import { DEFAULT_DISCORD_SETTINGS } from '../src/settings.js'
import { DISCORD_SETTINGS_NAMESPACE } from '../src/settings-namespace.js'
import { THREAD_BINDINGS_TABLE } from '../src/state/domain.js'
import type { DshSystemPromptContribution, DshSystemPromptFace } from '../src/features/discord-guidance.js'

type DocumentListener = (ns: unknown, revision: number) => void

/** Minimal durable table stand-in: the composition reads and binds through it. */
function fakeDurableTable() {
  const rows = new Map<string, unknown>()
  return {
    rows,
    get: (key: string) => rows.get(key),
    keys: () => rows.keys(),
    entries: () => rows.entries(),
    bind: (key: string, value: unknown) => {
      rows.set(key, value)
      return Promise.resolve({ ok: true })
    },
    delete: (key: string) => Promise.resolve(rows.delete(key)),
  }
}

/**
 * Minimal storage domain so the composition reaches its wiring region. The
 * thread-binding table can be pre-seeded with session ids, which is what the
 * live membership scan (`boundSessionIdSet`) reads on every assembly.
 */
function fakeStorageDomain(boundSessionIds: ReadonlyArray<string> = []) {
  const tables = new Map<string, ReturnType<typeof fakeDurableTable>>()
  const table = (name: string) => {
    let existing = tables.get(name)
    if (existing === undefined) {
      existing = fakeDurableTable()
      tables.set(name, existing)
    }
    return existing
  }
  const threadTable = table(THREAD_BINDINGS_TABLE)
  boundSessionIds.forEach((sessionId, index) => {
    threadTable.rows.set(`app-1:333333333333333333:thread-${String(index)}`, {
      sessionId,
      workspaceId: 'ws-1',
      createdBy: 'user-1',
      createdAtMs: 1,
    })
  })
  return { table, close: () => Promise.resolve(), tables }
}

function fakeHostContext(options: {
  systemPrompt?: DshSystemPromptFace
  boundSessionIds?: ReadonlyArray<string>
} = {}) {
  const handlers = new Map<string, DocumentListener[]>()
  const domain = fakeStorageDomain(options.boundSessionIds)
  const storageDomain = { open: () => Promise.resolve(domain) }
  const ctx = {
    inject: vi.fn(),
    logger: { debug: vi.fn(), warn: vi.fn() },
    // The composition reads this service as a context property (as real
    // Cordis proxies expose it); every other service rides ctx.get.
    storageDomain,
    on: vi.fn((event: string, listener: DocumentListener) => {
      const list = handlers.get(event) ?? []
      list.push(listener)
      handlers.set(event, list)
      return () => {}
    }),
    get: (serviceName: string) => ({
      sessionController: { prompt: () => {}, create: () => {}, list: () => {}, cancel: () => {}, updateQueue: () => {}, selectModel: () => {}, modelCatalog: () => {}, follow: () => {}, control: () => {}, resolveAgent: () => {} }, workspaceController: { follow: () => {} }, sessionQuery: { observeSession: () => {} }, webServer: { register: () => {} }, commands: { execute: () => {} }, permissionPresets: { catalog: () => {} },
      credentials: { resolve: () => {}, describe: () => {}, set: () => {}, unset: () => {} },
      settings: { describe: () => [], update: () => {} },
      storageDomain,
      systemPrompt: options.systemPrompt,
      approval: { request: () => Promise.resolve() },
      userQuestions: { ask: () => Promise.resolve() },
      connection: { rpc: { handle: () => () => {} }, requestRejection: () => {} },
    })[serviceName],
    // Execute the effect body so a registration inside composition runs.
    effect: vi.fn((execute: () => unknown) => execute()),
  }
  return { ctx, handlers, domain }
}

describe('package scaffold', () => {
  it('exports the stable Cordis plugin identity', () => {
    expect(name).toBe('dsh-discord')
  })

  it('binds the settings boundary over the namespace document event (0.1.7 forms model)', () => {
    const { ctx, handlers } = fakeHostContext()
    apply(ctx as never)
    const listeners = handlers.get('settings/document-updated') ?? []
    expect(listeners.length).toBe(1)
    // Another namespace's revision bump is not ours: no apply, no log.
    listeners[0]?.('some-other-namespace', 1)
    expect(ctx.logger.debug).not.toHaveBeenCalled()
    // Our namespace bumps re-apply the settings snapshot.
    listeners[0]?.(DISCORD_SETTINGS_NAMESPACE, 1)
    expect(ctx.logger.debug).toHaveBeenCalledWith(expect.objectContaining({
      event: 'discord_settings_applied',
      enabled: false,
      allowedGuildCount: 0,
    }))
  })

  it('boots without the systemPrompt service and logs one service-absent diagnostic', async () => {
    // ISSUE-3 / RT-04: the shipped path discovers systemPrompt through an
    // optional ctx.get, so a host without that service must still boot — and
    // say once, on the record, that the directive could not be registered.
    const { ctx } = fakeHostContext()
    expect(() => { apply(ctx as never) }).not.toThrow()

    await vi.waitFor(() => {
      const events = ctx.logger.debug.mock.calls.map(([message]) => message as { event?: string })
      expect(events.filter(message => message.event === 'discord_guidance_service_absent')).toHaveLength(1)
    })
  })

  it('boots without the systemPrompt service and logs one guardrail service-absent diagnostic', async () => {
    // ISSUE-8 / #12: the guardrail context discovers systemPrompt through the
    // same optional ctx.get as the shipped guidance, so a host without the
    // service boots and records exactly one absence instead of throwing.
    const { ctx } = fakeHostContext()
    expect(() => { apply(ctx as never) }).not.toThrow()

    await vi.waitFor(() => {
      const events = ctx.logger.debug.mock.calls.map(([message]) => message as { event?: string })
      expect(events.filter(message => message.event === 'discord_guardrail_service_absent')).toHaveLength(1)
    })
  })

  it('registers the guidance section and gates it on the live binding table', async () => {
    // The wiring half of ISSUE-3: registration goes through ctx.effect, the
    // gate reads the live settings snapshot, and membership is re-derived
    // from the thread-binding table on every assembly (RT-03). The guardrail
    // (ISSUE-8) registers a second, independent context in the same assembly.
    const contributions: DshSystemPromptContribution[] = []
    const systemPrompt: DshSystemPromptFace = {
      context: (contribution) => {
        contributions.push(contribution)
        return () => {}
      },
    }
    const { ctx, domain } = fakeHostContext({ systemPrompt, boundSessionIds: ['session-discord'] })
    apply(ctx as never, { ...DEFAULT_DISCORD_SETTINGS, enabled: true } as never)

    await vi.waitFor(() => { expect(contributions).toHaveLength(2) })
    const contribution = contributions.find(item => item.name === 'discord:channel-guidance')
    expect(contribution?.order).toBe(220)
    const text = contribution?.text
    if (typeof text !== 'function') throw new Error('guidance text callback missing')

    const bound = text({ agent: { session: { id: 'session-discord' } } })
    expect(bound).toContain('Discord')
    expect(text({ agent: { session: { id: 'session-web' } } })).toBe('')

    // The guardrail context is present, bound-only, literal order 221.
    const guardrail = contributions.find(item => item.name === 'discord:orchestrator-guardrail')
    expect(guardrail?.order).toBe(221)
    const guardrailText = guardrail?.text
    if (typeof guardrailText !== 'function') throw new Error('guardrail text callback missing')
    expect(guardrailText({ agent: { session: { id: 'session-discord' } } })).toContain('orchestrator')
    expect(guardrailText({ agent: { session: { id: 'session-web' } } })).toBe('')

    // Retire the binding: the very next assembly sees the live table without
    // the session, so both directives stop (a cached reverse set would leak).
    domain.table(THREAD_BINDINGS_TABLE).rows.clear()
    expect(text({ agent: { session: { id: 'session-discord' } } })).toBe('')
    expect(guardrailText({ agent: { session: { id: 'session-discord' } } })).toBe('')
  })
})
