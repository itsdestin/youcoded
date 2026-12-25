import { announce } from '../utils/announce';
import { connected } from './pending-action';
import { NOT_CONNECTED } from '../utils/notice-words';

/** Only for a press that leaves words (or files) in the message box. */
export const NOT_CONNECTED_DRAFT_KEPT = 'Not connected — your message is still here. Send it again when you reconnect.';

/** True, with a notice, when a press must not go out offline (Compact, Clear, list picks).
 *  The bridge would hold it and run it on reconnect, so a Clear could remove what another
 *  device said meanwhile. */
export function refusedWhileDisconnected(draftKept = false): boolean {
  if (connected()) return false;
  announce(draftKept ? NOT_CONNECTED_DRAFT_KEPT : NOT_CONNECTED);
  return true;
}
