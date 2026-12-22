// Where Claude Code runs on a device that cannot start programs (iPhone): in "the box", a small
// Linux computer in a hidden page (ios/runtime/box/register.ts). It shares the app's home folder, so
// only what STARTS Claude Code asks here. Desktop and Android never set a box.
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

/** Hands a hook connection from the box to HookRelay.accept. Null until the backend's start-up
 *  sets it; a connection arriving meanwhile is closed. */
type HookInlet = (connection: Duplex) => void;
let inlet: HookInlet | null = null;
export function setHookInlet(fn: HookInlet | null): void { inlet = fn; }
export function hookInlet(): HookInlet | null { return inlet; }

// The box's first-start progress lives here so first-run.ts can show it without importing iPhone-only code.
export interface ClaudeBoxProgress { stage: 'ready' | 'tools' | 'download'; ratio?: number; mb?: number; toolsDone?: number; toolsTotal?: number }
const progressListeners = new Set<(p: ClaudeBoxProgress) => void>();
/** Listen to the box's start progress; returns the stop function. */
export function onClaudeBoxProgress(fn: (p: ClaudeBoxProgress) => void): () => void {
  progressListeners.add(fn);
  return () => { progressListeners.delete(fn); };
}
/** @public (ios/runtime/box/register.ts) */
export function publishClaudeBoxProgress(p: ClaudeBoxProgress): void {
  for (const fn of progressListeners) { try { fn(p); } catch { /* benign: one listener's fault must not stop the others */ } }
}

let box: ClaudeBox | null = null;
export function setClaudeBox(b: ClaudeBox | null): void { box = b ? gated(b) : null; }

// The box's first start downloads about 110-200 MB, so until one start has finished, quick questions
// answer as "not installed". Only an explicit `ensure` (the person logs in or opens a Claude Code
// chat) may begin the download; App Store review also depends on that.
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
/** Called after every start that worked. */
export async function noteClaudeBoxSetUp(): Promise<void> {
  if (setUp === true) return;
  setUp = true;
  await fs.promises.mkdir(path.dirname(READY_MARK()), { recursive: true }).then(() => fs.promises.writeFile(READY_MARK(), '')).catch(() => { /* benign: asked again next launch, which starts nothing new */ });
}
/** Answers without starting anything. */
export function claudeBoxSetUp(): Promise<boolean> { return boxSetUp(); }
/** Tests only. */
export function resetClaudeBoxForTests(): void { setUp = null; }

/** Non-null only when this device cannot start programs and a usable box was plugged in. */
export function claudeBox(): ClaudeBox | null {
  return !canRunPrograms() && box && box.available() ? box : null;
}

/** The one answer for "is Claude Code possible here" (programs in general: `canRunPrograms()`). */
export function canRunClaudeCode(): boolean {
  return canRunPrograms() || claudeBox() !== null;
}
