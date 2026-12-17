// run-settings-command.ts — what a command button outside the chat (Settings > Appearance > Build new theme, and the others that call
// App's onRunCommand) does in the chat that is open.
//
// WHY its own module: the routing differs by chat type, and App is too large to test it there.
// - Antigravity: sent exactly as if the person had typed it in the message box (AGY_COMMAND_EVENT -> InputBar.sendMessage), which is how
//   `/theme-builder` already works when typed there. WHY (round-2 fault 4): it used to fall through to the terminal path, which an
//   Antigravity chat does not have, and the refusal then blamed "YouCoded-runtime sessions".
// - Every other chat: the slash dispatcher first, then Claude Code's terminal, then the "not available here" notice (unchanged).
import { AGY_COMMAND_EVENT } from './agy-side-feed';

export interface SettingsCommandDeps {
  sessionId: string;
  provider: string | undefined;
  /** The dispatcher's answer, run where the provider is known (App.runSlashResult). True when it was dealt with. */
  runThroughDispatcher(command: string): boolean;
  /** Claude Code's terminal. False when it refused. */
  sendToTerminal(text: string): boolean;
  /** "/x isn't available here". */
  notHere(command: string): void;
}

export function runSettingsCommand(command: string, deps: SettingsCommandDeps): void {
  if (deps.provider === 'antigravity') {
    window.dispatchEvent(new CustomEvent(AGY_COMMAND_EVENT, { detail: { sessionId: deps.sessionId, text: command, send: true } }));
    return;
  }
  if (deps.runThroughDispatcher(command)) return;
  // Claude Code fallback: not a dispatcher command, so hand the raw text to the terminal the way this button always did.
  if (!deps.sendToTerminal(`${command} \r`)) deps.notHere(command);
}
