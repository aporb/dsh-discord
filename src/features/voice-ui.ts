/**
 * The one-visible-line voice acknowledgement seam (ISSUE-6 / #10, STT-3).
 *
 * The voice pipeline owns the user-visible lifecycle for a note: it posts a
 * "transcribing…" ack, then EDITS that same message into the Heard quote on
 * success or into the failure line on failure — never a second line, never a
 * stale ack plus a failure. Every payload is a silent message with mentions
 * disabled. The port never throws; a failed post/edit is logged and the
 * caller decides whether to post the failure line once.
 */

/** Discord's suppress-notifications message flag. */
const SUPPRESS_NOTIFICATIONS_FLAG = 1 << 12
/** No mention form may notify from a voice ack. */
const ALLOWED_MENTIONS_NONE = { parse: [] as string[] }

export type VoiceUiRestResult =
  | { outcome: 'completed'; body?: { id?: unknown } | undefined }
  | { outcome: 'rejected' }
  | { outcome: 'unknown' }

/** The narrow REST face the UI port needs (the shared client in production). */
export interface VoiceUiRest {
  request(
    method: 'POST' | 'PATCH',
    path: string,
    payload: Record<string, unknown>,
  ): Promise<VoiceUiRestResult>
}

export interface VoiceUiPort {
  /** Post one silent line; returns the message id when Discord confirms it. */
  postSilentLine(threadId: string, content: string): Promise<string | undefined>
  /** Edit that line in place; true only when Discord confirmed the edit. */
  editSilentLine(threadId: string, messageId: string, content: string): Promise<boolean>
}

export interface VoiceUiDeps {
  rest: () => Promise<VoiceUiRest | undefined>
  log: (event: string, detail?: unknown) => void
}

export function createVoiceUi(deps: VoiceUiDeps): VoiceUiPort {
  return {
    async postSilentLine(threadId, content) {
      try {
        const rest = await deps.rest()
        if (rest === undefined) {
          deps.log('discord_voice_ack_failed', { threadId })
          return undefined
        }
        const sent = await rest.request('POST', `/channels/${threadId}/messages`, {
          content,
          flags: SUPPRESS_NOTIFICATIONS_FLAG,
          allowed_mentions: ALLOWED_MENTIONS_NONE,
        })
        const id = sent.outcome === 'completed' ? sent.body?.id : undefined
        if (typeof id === 'string' && id !== '') return id
        deps.log('discord_voice_ack_failed', { threadId })
        return undefined
      } catch {
        deps.log('discord_voice_ack_failed', { threadId })
        return undefined
      }
    },

    async editSilentLine(threadId, messageId, content) {
      try {
        const rest = await deps.rest()
        if (rest === undefined) {
          deps.log('discord_voice_edit_failed', { threadId, messageId })
          return false
        }
        const edited = await rest.request('PATCH', `/channels/${threadId}/messages/${messageId}`, {
          content,
          flags: SUPPRESS_NOTIFICATIONS_FLAG,
          allowed_mentions: ALLOWED_MENTIONS_NONE,
        })
        if (edited.outcome === 'completed') return true
        deps.log('discord_voice_edit_failed', { threadId, messageId })
        return false
      } catch {
        deps.log('discord_voice_edit_failed', { threadId, messageId })
        return false
      }
    },
  }
}
