import type { NativeSendResult } from '../../shared/types';
import { aboutPicture, MESSAGE_NOT_SENT, MESSAGE_UNSURE, SEND_HELD_BACK, movingSentence } from '../utils/notice-words';
import { raiseNotice } from './raise-notice';

/** The sentence for a known held-back refusal; nothing for any other answer. */
function heldBackCopy(result: NativeSendResult | undefined): string | undefined {
  // SEND_HELD_BACK is the one list of reasons (type-checked); an unknown newer one is "unsure".
  if (result?.status === 'failed' && result.reason === 'moving') return movingSentence(result.to);
  if (result?.status === 'failed' && Object.hasOwn(SEND_HELD_BACK, result.reason)) {
    const words = SEND_HELD_BACK[result.reason];
    return 'file' in result && result.file ? aboutPicture(words, result.file) : words;
  }
  return undefined;
}

/** Known refusals are held-back notices (`floating` toast); "not sent / can't tell" go in that
 *  chat's strip until the next send. */
export function reportSendFailure(sessionId: string, result: NativeSendResult | undefined, floating: (message: string) => void): void {
  const held = heldBackCopy(result);
  if (held) { floating(held); return; }
  // A missing acknowledgement may have run: checking is safer than retrying.
  raiseNotice(sessionId, 'warn', result ? 'send-failed-generic' : 'send-unconfirmed', result ? MESSAGE_NOT_SENT : MESSAGE_UNSURE, { leave: 'resolved' });
}
