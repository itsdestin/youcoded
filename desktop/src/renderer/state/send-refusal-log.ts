import type { SendRefusal } from '../../shared/send-refusal';

/** One line in the computer's log per refused send. Never throws: a log must not change what a send does. */
export function noteSendRefused(reason: SendRefusal, sessionId: string | undefined): void {
  try { window.claude?.session?.noteSendRefused?.(sessionId ?? '', reason); } catch { /* an older host */ }
}
