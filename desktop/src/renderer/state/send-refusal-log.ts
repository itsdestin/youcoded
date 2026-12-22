import type { SendRefusal } from '../../shared/send-refusal';
import { reportFailure } from '../utils/report-failure';

/** One line in the computer's log per refused send. Never throws: a log must not change what a send does. */
export function noteSendRefused(reason: SendRefusal, sessionId: string | undefined): void {
  try { window.claude?.session?.noteSendRefused?.(sessionId ?? '', reason); } catch (cause) { reportFailure({ what: 'write a refused send to the log', cause, where: 'send-refusal-log.noteSendRefused', show: 'log-only' }); }
}
