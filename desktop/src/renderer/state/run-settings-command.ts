// What a command button outside the chat (App's onRunCommand) does with its command.
// Antigravity gets it as if typed in the message box (it has no terminal); other chats try
// the slash dispatcher, then Claude Code's terminal, then "not available here".
import { AGY_COMMAND_EVENT } from './agy-side-feed';
import { isWatchedChat } from './watch-state';

export interface SettingsCommandDeps {
  sessionId: string | null;
  provider: string | undefined;
  /** No chat on this device takes commands: none is open, or the open one runs on another device. */
  noChatHere(command: string): void;
  /** True when dealt with. */
  runThroughDispatcher(command: string): boolean;
  /** False when refused. */
  sendToTerminal(text: string): boolean;
  notHere(command: string): void;
  /** Antigravity: no message box on screen took the command. */
  notSent(command: string): void;
}

export function runSettingsCommand(command: string, deps: SettingsCommandDeps): void {
  if (!deps.sessionId || isWatchedChat(deps.sessionId)) { deps.noChatHere(command); return; }
  if (deps.provider === 'antigravity') {
    // Cancelable: InputBar marks a command it took.
    const taken = !window.dispatchEvent(new CustomEvent(AGY_COMMAND_EVENT, { detail: { sessionId: deps.sessionId, text: command, send: true }, cancelable: true }));
    if (!taken) deps.notSent(command);
    return;
  }
  if (deps.runThroughDispatcher(command)) return;
  // Not a dispatcher command: raw text to the terminal.
  if (!deps.sendToTerminal(`${command} \r`)) deps.notHere(command);
}
