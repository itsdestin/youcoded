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
import fs from 'fs';
import os from 'os';
import path from 'path';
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

// How far the box's first start has got (the page reports it; ios/runtime/box/register.ts publishes it here). WHY here:
// setup (first-run.ts) shows it on the "Installing Claude Code" card, and setup must not import the iPhone-only code.
export interface ClaudeBoxProgress { stage: 'ready' | 'tools' | 'download'; ratio?: number; mb?: number; toolsDone?: number; toolsTotal?: number }
const progressListeners = new Set<(p: ClaudeBoxProgress) => void>();
/** Listen to the box's start progress; returns the stop function. */
export function onClaudeBoxProgress(fn: (p: ClaudeBoxProgress) => void): () => void {
  progressListeners.add(fn);
  return () => { progressListeners.delete(fn); };
}
/** Called by the iPhone's box (register.ts) as its first start moves on. */
export function publishClaudeBoxProgress(p: ClaudeBoxProgress): void {
  for (const fn of progressListeners) { try { fn(p); } catch { /* benign: one listener's fault must not stop the others */ } }
}

let box: ClaudeBox | null = null;
/** Called once by the iPhone backend at start-up. Nothing on desktop or Android calls it. */
export function setClaudeBox(b: ClaudeBox | null): void { box = b ? gated(b) : null; }

// WHY a gate (Destin, 2026-12-13: "download when clicking log in with claude"): the box's first start downloads
// Claude Code and its tools (about 110-200 MB). Many places ask Claude Code a quick question (the sign-in check at
// launch, the account status in Settings), and each one used to start the box, so a person who only ever wanted
// ChatGPT paid for the download, and Apple's reviewer saw code fetched nobody asked for. Now, until the box has
// finished one start on this phone, a question is answered the way a computer without Claude Code answers it (a
// missing program), and only an explicit start (`ensure`: "Log in with Claude", or a Claude Code chat the person
// opens) begins the download. After that one start, everything behaves as before.
const READY_MARK = (): string => path.join(os.homedir(), '.claude', 'youcoded-box-ready');
let setUp: boolean | null = null; // known once read; true for good after the first start
async function boxSetUp(): Promise<boolean> {
  if (setUp === null) setUp = await fs.promises.access(READY_MARK()).then(() => true, () => false);
  return setUp;
}
function notSetUp(): Error {
  return Object.assign(new Error('Claude Code is not set up on this phone yet'), { code: 'ENOENT' });
}
function gated(b: ClaudeBox): ClaudeBox {
  return {
    available: () => b.available(),
    ensure: async () => {
      await b.ensure();
      await noteClaudeBoxSetUp();
    },
    startWorker: (sessionId) => b.startWorker(sessionId),
    runClaude: async (args, timeoutMs) => {
      if (!(await boxSetUp())) throw notSetUp();
      return b.runClaude(args, timeoutMs);
    },
  };
}
/** Remember that Claude Code finished setting up on this phone. Called after every start that worked. */
export async function noteClaudeBoxSetUp(): Promise<void> {
  if (setUp === true) return;
  setUp = true;
  await fs.promises.mkdir(path.dirname(READY_MARK()), { recursive: true }).then(() => fs.promises.writeFile(READY_MARK(), '')).catch(() => { /* benign: asked again next launch, which starts nothing new */ });
}
/** Has Claude Code finished setting up on this phone at least once? Answers without starting anything. */
export function claudeBoxSetUp(): Promise<boolean> { return boxSetUp(); }
/** Tests only: forget what was read from the phone. */
export function resetClaudeBoxForTests(): void { setUp = null; }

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
