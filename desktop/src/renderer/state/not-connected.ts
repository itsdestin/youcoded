import { announce } from '../utils/announce';
import { connected } from './pending-action';

/** True, with a notice, when a press must not go out because the connection is down. For Compact and Clear, however they are asked for.
 *  WHY: the bridge (remote-shim.ts `send`) would hold the request and run it on reconnect, long after the press, so a Clear could take out
 *  what another device had said in between. The message box refuses earlier, with words about the text it keeps. */
export function refusedWhileDisconnected(): boolean {
  if (connected()) return false;
  announce('Not connected — try again when you reconnect.');
  return true;
}
