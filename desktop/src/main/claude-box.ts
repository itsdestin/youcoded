// claude-box.ts — where Claude Code runs when this device cannot start programs (an iPhone).
//
// WHY (card #89): an iPhone app may not start any program, but a page's own engine may run one. The iPhone build
// therefore runs the real Claude Code inside "the box", a small Linux computer in a hidden page, and plugs it in
// here (ios/runtime/box/register.ts, like the built-in shell in harness/shell-registry.ts). The box shares the
// app's home folder at the same path, so everything that READS Claude Code's files is untouched; only the two
// things that START Claude Code ask this file: a session's terminal worker, and one-off commands
// (`claude --version`, `claude auth status`). Nothing on desktop or Android ever sets a box, so they are unchanged.
import type { ChildProcess } from 'child_process';
import type { Duplex } from 'stream';
import { canRunPrograms } from './headless/host-bridge';

/** The part of a worker program (child_process) the session manager uses; a box session's thread looks the same. */
type SessionWorker = Pick<ChildProcess, 'send' | 'on' | 'once' | 'off' | 'removeListener' | 'connected' | 'disconnect' | 'kill' | 'stderr'>;

interface ClaudeBox {
  /** Can this phone run the box at all (new enough iOS)? Known at start-up, without starting it. */
  available(): boolean;
  /** Start the box if it is not running; settles when Claude Code can be run in it. */
  ensure(): Promise<void>;
  /** A terminal worker for one session, speaking pty-worker.js's messages. */
  startWorker(sessionId: string): SessionWorker;
  /** Run `claude <args>` in the box. Resolves on exit 0; otherwise rejects with `stdout`/`stderr`/`code` on the
   *  error, the way `execFile` does (callers already read the JSON off a failed `auth status`). */
  runClaude(args: string[], timeoutMs?: number): Promise<{ stdout: string; stderr: string }>;
}

/** Where a hook connection that came out of the box is handed to the app's hook relay (HookRelay.accept). Set by
 *  the backend's start-up, read by the box's bridge; null until then, and a connection that arrives meanwhile is closed. */
type HookInlet = (connection: Duplex) => void;
let inlet: HookInlet | null = null;
export function setHookInlet(fn: HookInlet | null): void { inlet = fn; }
export function hookInlet(): HookInlet | null { return inlet; }

let box: ClaudeBox | null = null;
/** Called once by the iPhone backend at start-up. Nothing on desktop or Android calls it. */
export function setClaudeBox(b: ClaudeBox | null): void { box = b; }

/** The box, when Claude Code must run in it: this device cannot start programs AND a usable box was plugged in.
 *  Null everywhere else, so a caller's ordinary path stays exactly as it was. */
export function claudeBox(): ClaudeBox | null {
  return !canRunPrograms() && box && box.available() ? box : null;
}

/** Can Claude Code run on this device? THE one answer for "is Claude Code possible here" (programs in general
 *  stay `canRunPrograms()`): every computer and Android, and an iPhone whose iOS can run the box. */
export function canRunClaudeCode(): boolean {
  return canRunPrograms() || claudeBox() !== null;
}
