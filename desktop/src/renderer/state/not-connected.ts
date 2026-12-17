import { announce } from '../utils/announce';
import { connected } from './pending-action';

/** Only for a press that leaves words (or files) in the message box. */
export const NOT_CONNECTED_DRAFT_KEPT = 'Not connected — your message is still here. Send it again when you reconnect.';

/** True, with a notice, when a press must not go out because the connection is down. For Compact and Clear, however they are asked for, and
 *  for anything chosen from the command and skill list. `draftKept`: the message box holds something, and still will.
 *  WHY: the bridge (remote-shim.ts `send`) would hold the request and run it on reconnect, long after the press, so a Clear could take out
 *  what another device had said in between. The message box refuses earlier, with words about the text it keeps. */
export function refusedWhileDisconnected(draftKept = false): boolean {
  if (connected()) return false;
  announce(draftKept ? NOT_CONNECTED_DRAFT_KEPT : 'Not connected — try again when you reconnect.');
  return true;
}
