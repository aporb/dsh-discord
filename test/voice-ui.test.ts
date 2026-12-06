/**
 * Voice UI seam (ISSUE-6 / #10): exactly one visible line per voice note.
 * The pipeline posts the transcribing ack and edits THAT message into the
 * Heard quote or the failure line; every payload is a silent,
 * mention-free message. The port never throws.
 */

import { describe, expect, it, vi } from 'vitest'

import { createVoiceUi, type VoiceUiRest, type VoiceUiRestResult } from '../src/features/voice-ui.js'

interface RequestRecord {
  method: 'POST' | 'PATCH'
  path: string
  payload: Record<string, unknown>
}

function fakeRest(results: Array<VoiceUiRestResult>): { rest: VoiceUiRest; calls: RequestRecord[] } {
  const calls: RequestRecord[] = []
  const rest: VoiceUiRest = {
    request: (method, path, payload) => {
      calls.push({ method, path, payload })
      return Promise.resolve(results.shift() ?? { outcome: 'completed', body: { id: 'msg-1' } })
    },
  }
  return { rest, calls }
}

function createUi(rest: VoiceUiRest | undefined, log = vi.fn()) {
  return { ui: createVoiceUi({ rest: () => Promise.resolve(rest), log }), log }
}

describe('voice UI port', () => {
  it('posts one silent, mention-free line and returns its message id', async () => {
    const { rest, calls } = fakeRest([{ outcome: 'completed', body: { id: 'msg-42' } }])
    const { ui } = createUi(rest)
    const id = await ui.postSilentLine('thread-1', '🎙️ Transcribing voice note…')
    expect(id).toBe('msg-42')
    expect(calls).toHaveLength(1)
    expect(calls[0]?.method).toBe('POST')
    expect(calls[0]?.path).toBe('/channels/thread-1/messages')
    expect(calls[0]?.payload['content']).toBe('🎙️ Transcribing voice note…')
    expect(calls[0]?.payload['flags']).toBe(4096) // Discord suppress-notifications bit
    expect(calls[0]?.payload['allowed_mentions']).toEqual({ parse: [] })
  })

  it('edits the ack message with PATCH and the same silent flags', async () => {
    const { rest, calls } = fakeRest([{ outcome: 'completed', body: {} }])
    const { ui } = createUi(rest)
    expect(await ui.editSilentLine('thread-1', 'msg-42', '🎙️ Heard: hi')).toBe(true)
    expect(calls[0]?.method).toBe('PATCH')
    expect(calls[0]?.path).toBe('/channels/thread-1/messages/msg-42')
    expect(calls[0]?.payload['content']).toBe('🎙️ Heard: hi')
    expect(calls[0]?.payload['flags']).toBe(4096)
    expect(calls[0]?.payload['allowed_mentions']).toEqual({ parse: [] })
  })

  it('logs a failed post/edit and never throws or doubles the line', async () => {
    const failed = fakeRest([{ outcome: 'rejected' }, { outcome: 'unknown' }])
    const { ui, log } = createUi(failed.rest)
    expect(await ui.postSilentLine('thread-1', 'ack')).toBeUndefined()
    expect(await ui.editSilentLine('thread-1', 'msg-1', 'heard')).toBe(false)
    expect(log).toHaveBeenCalledWith('discord_voice_ack_failed', { threadId: 'thread-1' })
    expect(log).toHaveBeenCalledWith('discord_voice_edit_failed', { threadId: 'thread-1', messageId: 'msg-1' })

    const missing = createUi(undefined)
    expect(await missing.ui.postSilentLine('thread-1', 'ack')).toBeUndefined()
    expect(await missing.ui.editSilentLine('thread-1', 'msg-1', 'heard')).toBe(false)
    expect(missing.log).toHaveBeenCalledTimes(2)
  })

  it('contains a throwing REST face and returns no id instead of propagating', async () => {
    const throwing: VoiceUiRest = {
      request: () => Promise.reject(new Error('rest boom')),
    }
    const { ui, log } = createUi(throwing)
    expect(await ui.postSilentLine('thread-1', 'ack')).toBeUndefined()
    expect(await ui.editSilentLine('thread-1', 'msg-1', 'x')).toBe(false)
    expect(log).toHaveBeenCalledTimes(2)
  })
})
