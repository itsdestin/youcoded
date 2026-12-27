import { isSendId } from './send-outcome-types'

export type ClaudeControlRequest =
  | { kind: 'send-text'; text: string; sendId: string }
  | { kind: 'stop' }
  | { kind: 'command'; command: 'model' | 'clear' | 'compact' | 'autocompact'; args?: string; notice?: 'model-switch' }

/** Claude Code's auto-compact size for one chat, as it is really running (main/claude-auto-compact.ts). */
export interface AutoCompactState {
  /** Tokens the chat can hold before Claude Code summarizes it; the whole model window when that is switched off. */
  size: number
  modelWindow: number
  enabled: boolean
  /** Set by the computer's environment, which outranks every setting the app can change. */
  fixed?: true
}

/** The computer's refusal while a reply is being written; the popup has its own sentence for it. */
export const AUTO_COMPACT_BUSY = 'turn-in-flight'

/** Mesh watching: a line typed in a window that only WATCHES a chat was not taken by the host. `reason` is the host's or the link's own word (host-offline,
 *  no-answer, ...); the text must stay in the box (`keepText`). Absent on every ordinary result. */
interface WatchNotSent { reason: string; keepText: true }

export type ClaudeControlResult =
  | { status: 'accepted'; requestId: string; model?: string; claudeSessionId?: string; settledUuid?: string }
  | { status: 'unavailable' }
  | { status: 'rejected'; message: string; notSent?: WatchNotSent }
  | { status: 'unknown'; message: string; notSent?: WatchNotSent }

/**
 * How long a started /compact may run before the app stops waiting. WHY not the ordinary 60 s: Claude Code answers only
 * once the summary is written, which often takes over 60 s (up to ~5 min). A backstop for a hung Claude Code.
 */
export const COMPACT_CONTROL_TIMEOUT_MS = 15 * 60_000

export interface ClaudeControlState {
  claudeSessionId?: string
  model?: string
  turnId?: string | null
  /** Exact opening prompt row from session.append, paired with turnId (not the host's latest user). */
  turnUserUuid?: string | null
}

/** WHY: IPC and HTTP input are untrusted even when the caller has TypeScript types. */
export function isClaudeControlRequest(value: unknown): value is ClaudeControlRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const v = value as Record<string, unknown>
  const keys = (allowed: string[]) => Object.keys(v).every(key => allowed.includes(key))
  const bounded = (text: unknown, max: number, empty = true) => typeof text === 'string' && text.length <= max && (empty || text.length > 0) && !text.includes('\0')
  switch (v.kind) {
    case 'send-text': return keys(['kind', 'text', 'sendId']) && bounded(v.text, 262144, false) && isSendId(v.sendId)
    case 'stop': return keys(['kind'])
    // WHY its own shape: Claude Code saves this argument in the user's settings, and with no argument it opens a menu in the
    // terminal that nobody in the chat can see.
    case 'command': if (v.command === 'autocompact') return keys(['kind', 'command', 'args']) && typeof v.args === 'string' && /^[1-9]\d{5,6}$/.test(v.args)
      return keys(['kind', 'command', 'args', 'notice']) && ['model', 'clear', 'compact'].includes(v.command as string)
      && (v.args === undefined || bounded(v.args, 8192)) && (v.notice === undefined || v.notice === 'model-switch')
    default: return false
  }
}
