// ShellRegistry: the one owner of every native Bash command that outlives its call (background start,
// or handed off at the time limit). One per session; NativeSessionHost owns its lifetime.
// Output goes to an on-disk log from the first byte; a ring stays in memory; the card gets a tail.
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams, type SpawnOptions, type SpawnOptionsWithoutStdio } from 'child_process';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import { randomBytes } from 'crypto';
import type { ShellRunView, ShellStopReason } from '../../shared/types';
import { canRunPrograms } from '../headless/host-bridge';
import { spillDirFor, sweepOldSpillFilesOnce, writeSpillCapped, isSpillCapped } from './tools/spill-paths';
import { ENV_SENTINEL, normalizeNewlines, stripAnsi, stripSentinelLines } from './tools/shell-text';
import { RunningCalls } from './askpass/running-calls';
import { inOwnScope } from '../own-scope';
import { forgetOnCallExit } from './askpass/admin-forget';
import { OWNER } from './specialists/delegation-ledger';
import { groupAlive, judgeOrphan, processStartStamp, type PersistedShellRun, type ShellPersistence } from './shell-sidecar';

// Hand-offs never count.
export const MAX_EXPLICIT_RUNNING = 5;
// Margin over the finished notice.
export const RING_LINES = 200;
// After `exit`, wait this long for stdio `close`: `exit` fires before the last stdout chunk, but a
// grandchild (`sleep 100 &`) can keep the pipe open forever.
const EXIT_DRAIN_GRACE_MS = 200;
// The wire can be a phone on cellular.
export const WIRE_TAIL_LINES = 40;
export const NOTICE_TAIL_LINES = 50;
// SIGTERM first, SIGKILL this long after.
const TERM_GRACE_MS = 2_000;
const KILL_WAIT_MS = 5_000;
// ≤4 'change' events per second per run.
const CHANGE_DEBOUNCE_MS = 250;
// How often a leftover run (its shell already exited) is checked for life.
const LEFTOVER_POLL_MS = 500;
// The model is told once at each mark that a run is STILL going: without it, models poll BashOutput
// endlessly on a hung command. Two marks, not a timer, so a long real job does not nag.
export const LONG_RUN_NOTICE_MS: readonly number[] = [5 * 60_000, 15 * 60_000];
// Bound per read(): logs reach hundreds of MB and reading one whole wedges the app.
export const READ_MAX_BYTES = 1_000_000;
// Ceiling on the unfinished last line (minified JSON, base64), flushed rather than held.
const MAX_PARTIAL_CHARS = 64_000;

export interface ShellRun {
  shellId: string;
  toolUseId: string;
  command: string;
  description?: string;
  cwd: string;
  child: ChildProcess;
  // Linux process start stamp: proves after a restart that a surviving group is not a reused pid.
  procStart?: string;
  logPath: string;
  logStream: fs.WriteStream;
  // ANSI-stripped; sentinels are filtered on read.
  tail: string[];
  partial: string;
  // Held back from the previous chunk: may be half a colour code or a lone \r.
  rawCarry?: string;
  // Byte offset into the log.
  lastReadBytes: number;
  // persistent_env on a handed-off call: unlink the env temp file when the command exits.
  captureEnv: boolean;
  startedAt: number;
  endedAt?: number;
  status: 'running' | 'exited' | 'stopped';
  exitCode?: number;
  // Died from a signal we did not send.
  signal?: string;
  stopReason?: ShellStopReason;
  detached: boolean;
  // A sudo password for this call was ACCEPTED; cleared on exit. Seeded only from
  // `acceptedToolCallIds`, never bare delivery: a wrong password must not show "Running as admin".
  admin: boolean;
  // Counts toward the cap.
  explicit: boolean;
  // See ShellAdoptSpec.leftover.
  leftover?: boolean;
  // Set by the host, never here.
  reported: boolean;
  exited: Promise<void>;
  // internals
  resolveExited: () => void;
  // Includes lines the ring has dropped.
  lineSeq: number;
  // -1 = log not capped.
  capSeq: number;
  ringReadSeq: number;
  logPending: number;
  logWaiters: Array<() => void>;
  logDone: Promise<void> | null;
  changeTimer: NodeJS.Timeout | null;
  longRunTimers: NodeJS.Timeout[];
  stillRunningNoticed?: boolean;
}

export interface ShellStartSpec {
  toolUseId: string;
  command: string;
  description?: string;
  cwd: string;
  shellCmd: string;
  shellArgs: string[];
  env: NodeJS.ProcessEnv;
}

export interface ShellAdoptSpec {
  toolUseId: string;
  command: string;
  description?: string;
  cwd: string;
  // The process bash.ts spawned, never restarted.
  child: ChildProcess;
  startedAt: number;
  // Captured output when no spill stream exists yet.
  seedLog: string | null;
  // Seeds the tail ring.
  recent: string;
  logPath: string | null;
  logStream: fs.WriteStream | null;
  captureEnv: boolean;
  // The shell has exited (`server &`) but its process group is still running: the run follows the group.
  leftover?: boolean;
}

export type ShellStartResult =
  | { ok: true; run: ShellRun; runningExplicit: number }
  | { ok: false; reason: 'cap'; running: string[] }
  | { ok: false; reason: 'spawn-failed'; detail: string };

// `run` is absent for a command restored after a restart.
export type KillResult = { ok: true; run?: ShellRun } | { ok: false; run?: ShellRun };

// A command from a previous app run; `watcher` only when its group was verified alive.
interface RestoredRun { rec: PersistedShellRun; watcher?: NodeJS.Timeout; stopReason?: ShellStopReason }
const ORPHAN_POLL_MS = 2_000;

// `restored`: output no longer streams.
function persistedToView(p: PersistedShellRun): ShellRunView {
  return {
    toolUseId: p.toolUseId, shellId: p.shellId, status: p.status, exitCode: p.exitCode, stopReason: p.stopReason,
    detached: p.detached, startedAt: p.startedAt, endedAt: p.endedAt, tail: p.tail, logPath: p.logPath,
    command: p.command, description: p.description, signal: p.signal,
    restored: true, exitUnknown: p.exitUnknown, maybeStillRunning: p.maybeStillRunning,
  };
}

// null = skip (a running record written by this process belongs to another registry).
// `rec` is the same object when nothing changed.
async function classifyPersisted(rec: PersistedShellRun): Promise<{ rec: PersistedShellRun; watch: boolean } | null> {
  if (rec.status !== 'running') return { rec, watch: false };
  if (rec.ownerInstance === OWNER.instanceId) return null;
  const verdict = await judgeOrphan(rec);
  if (verdict === 'running') return { rec, watch: true };
  return {
    rec: { ...rec, status: 'exited', exitUnknown: true, maybeStillRunning: verdict === 'maybe-running' || undefined, endedAt: rec.endedAt ?? Date.now() },
    watch: false,
  };
}

// For a conversation not live on this host: no watchers, nothing written or signalled.
export async function persistedRunViews(records: PersistedShellRun[]): Promise<ShellRunView[]> {
  const out: ShellRunView[] = [];
  for (const rec of records) {
    const judged = await classifyPersisted(rec);
    // viewOnly: no registry owns it, so screens hide Stop.
    if (judged) out.push({ ...persistedToView(judged.rec), viewOnly: true });
  }
  return out;
}

// The iPhone build's built-in shell, returning a child-process-shaped handle (no pid).
export type InAppSpawner = (command: string, opts: SpawnOptions) => ChildProcess;
let inAppSpawner: InAppSpawner | null = null;
// Set only by ios/runtime/shell/register.ts.
export function setInAppSpawner(fn: InAppSpawner | null): void {
  inAppSpawner = fn;
}

// Own process group on POSIX, so a kill reaches grandchildren. Windows walks the tree with taskkill.
// Two signatures so callers that omit `stdio` keep non-null stdout/stderr types.
export function spawnDetached(cmd: string, args: string[], opts: SpawnOptionsWithoutStdio): ChildProcessWithoutNullStreams;
export function spawnDetached(cmd: string, args: string[], opts: SpawnOptions): ChildProcess;
export function spawnDetached(cmd: string, args: string[], opts: SpawnOptions): ChildProcess {
  // An iPhone may not start programs: commands run in the app's built-in shell (ios/runtime/shell/).
  // The last argument is the command text, as with `bash -c`.
  if (!canRunPrograms()) {
    if (!inAppSpawner) throw new Error('this device has no way to run commands');
    return inAppSpawner(args[args.length - 1] ?? '', opts) as ChildProcessWithoutNullStreams;
  }
  const [run, runArgs] = inOwnScope(cmd, args, opts.env); // same pid and process group, so killing is unchanged
  return spawn(run, runArgs, { ...opts, windowsHide: true, detached: process.platform !== 'win32' });
}

// graceMs 0 = SIGKILL at once. Returns immediately; await `run.exited` for the exit.
export function killTree(child: ChildProcess, opts: { graceMs?: number } = {}): void {
  const pid = child.pid;
  if (!pid) {
    // The iPhone shell has no pid; elsewhere a missing pid means "never started".
    if (!canRunPrograms()) { try { child.kill(); } catch { /* benign: the command had already finished, so there is nothing left to stop */ } }
    return;
  }
  if (process.platform === 'win32') {
    try {
      const tk = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      tk.on('error', () => { try { child.kill(); } catch { /* already gone */ } });
    } catch {
      try { child.kill(); } catch { /* already gone */ }
    }
    return;
  }
  const signal = (sig: NodeJS.Signals) => {
    // -pid = the whole group; ESRCH/EPERM falls back to the single process.
    try { process.kill(-pid, sig); } catch { try { child.kill(sig); } catch { /* already gone */ } }
  };
  const grace = opts.graceMs ?? TERM_GRACE_MS;
  if (grace <= 0) { signal('SIGKILL'); return; }
  signal('SIGTERM');
  const t = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) signal('SIGKILL');
  }, grace);
  t.unref();
}

/** "3m 02s" / "11m 42s" / "40m" / "1h 5m" / "12s" — the card's own format. */
export function formatElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return sec ? `${m}m ${String(sec).padStart(2, '0')}s` : `${m}m`;
  return `${sec}s`;
}

const STOP_WORDS: Record<ShellStopReason, string> = {
  user: 'by you',
  assistant: 'by KillShell',
  'conversation-closed': 'when the conversation closed',
  'app-quit': 'when the app quit',
};

function elapsedOf(run: Pick<ShellRun, 'startedAt' | 'endedAt'>, now = Date.now()): string {
  return formatElapsed((run.endedAt ?? now) - run.startedAt);
}

// The model-facing state phrase for BashOutput and KillShell.
export function stateText(run: Pick<ShellRun, 'status' | 'exitCode' | 'signal' | 'stopReason' | 'startedAt' | 'endedAt'>, now = Date.now()): string {
  const elapsed = elapsedOf(run, now);
  if (run.status === 'running') return `running · ${elapsed}`;
  if (run.status === 'stopped') return `stopped (${STOP_WORDS[run.stopReason ?? 'user']}) · ${elapsed}`;
  const code = run.exitCode ?? (run.signal ? `? (killed by ${run.signal})` : '?');
  return `exited ${code} · ${elapsed}`;
}

// Model-facing text for a command from before a restart: "exit code unknown" and "may still be
// running" stay distinct from a plain exit, matching the chat cards.
export function restoredStateText(v: ShellRunView, now = Date.now()): string {
  if (v.maybeStillRunning) return `ended while the app was closed, and may still be running (it cannot be stopped from here) · exit code unknown`;
  if (v.exitUnknown) return `ended while the app was closed · exit code unknown`;
  return stateText(v, now);
}

// Shared by BashOutput's list mode and the task list so the two never disagree.
export function shellListLines(reg: Pick<ShellRegistry, 'list' | 'restoredViews'> | undefined): string[] {
  const short = (c: string) => (c.length > 60 ? `${c.slice(0, 55)}…` : c);
  return [
    ...(reg?.restoredViews() ?? []).map((r) => `${r.shellId} · ${restoredStateText(r)} · ${short(r.command ?? '')}`),
    ...(reg?.list() ?? []).map((r) => `${r.shellId} · ${stateText(r)} · ${short(r.command)}`),
  ];
}

// A user Stop is reported too; KillShell's own result is its notice.
export function formatFinishedNotice(
  run: Pick<ShellRun, 'shellId' | 'command' | 'status' | 'exitCode' | 'signal' | 'stopReason' | 'startedAt' | 'endedAt' | 'logPath'>,
  tail: string,
): string {
  const elapsed = elapsedOf(run);
  const head = run.status === 'stopped'
    ? `[Background command ${run.shellId} stopped ${STOP_WORDS[run.stopReason ?? 'user']} · after ${elapsed}]`
    : `[Background command ${run.shellId} finished · exit ${run.exitCode ?? (run.signal ? `? (killed by ${run.signal})` : '?')} · ${elapsed}]`;
  return `${head}\n$ ${run.command}\n${tail.trim() || '(no output)'}\nFull log: ${run.logPath}`;
}

export function formatLongRunningNotice(run: Pick<ShellRun, 'shellId' | 'command'>, elapsedMs: number): string {
  return `[Background command ${run.shellId} has been running for ${formatElapsed(elapsedMs)}]\n$ ${run.command}\n`
    + 'If that is within expectations, ignore this message. If it may be stuck, read its latest output with BashOutput '
    + 'or stop it with KillShell. You will still be told when it finishes; do not poll for it.';
}

// A process group, shaped for killTree. exitCode reads the GROUP's state, so the SIGKILL escalation still
// happens after its first process is gone, and never reaches a group id that has been reused.
function groupHandle(pid: number): ChildProcess {
  return {
    pid, signalCode: null,
    kill: () => false, // a refused group signal means there is nothing of ours left to signal
    get exitCode() { return groupAlive(pid) ? null : 0; },
  } as unknown as ChildProcess;
}

export class ShellRegistry extends EventEmitter {
  private runs = new Map<string, ShellRun>();
  // In-flight read() chain per run.
  private readonly readChains = new WeakMap<ShellRun, Promise<unknown>>();
  private readonly longRunNoticeMs: readonly number[];

  private readonly runningCalls: RunningCalls;
  private readonly wipeUpfront?: (toolCallId: string) => void;
  // toolCallIds whose password was ACCEPTED. Acceptance and run registration arrive in either order,
  // so `admin` comes from this Set, never from bare delivery. Cleared per id on exit.
  private readonly acceptedToolCallIds = new Set<string>();
  // Absent in tests and specialist children.
  private readonly sidecar?: ShellPersistence;
  // Restored commands have only a record (and maybe a pid): no child, stream or ring.
  private readonly restored = new Map<string, RestoredRun>();

  // `longRunNoticeMs` is a test seam. Production shares one RunningCalls with tools/bash.ts.
  constructor(
    private readonly sessionId: string,
    opts: { longRunNoticeMs?: readonly number[]; runningCalls?: RunningCalls; wipeUpfront?: (toolCallId: string) => void; sidecar?: ShellPersistence } = {},
  ) {
    super();
    this.sidecar = opts.sidecar;
    this.longRunNoticeMs = opts.longRunNoticeMs ?? LONG_RUN_NOTICE_MS;
    this.runningCalls = opts.runningCalls ?? new RunningCalls();
    this.wipeUpfront = opts.wipeUpfront;
  }

  get(shellId: string): ShellRun | undefined { return this.runs.get(shellId); }

  // Finished runs are never evicted: BashOutput would claim an existing command never existed.
  list(): ShellRun[] { return [...this.runs.values()]; }

  runningExplicitIds(): string[] {
    return this.list().filter((r) => r.explicit && r.status === 'running').map((r) => r.shellId);
  }

  // stdin 'ignore' so a command waiting for input fails fast instead of hanging.
  start(spec: ShellStartSpec): ShellStartResult {
    const running = this.runningExplicitIds();
    if (running.length >= MAX_EXPLICIT_RUNNING) return { ok: false, reason: 'cap', running };
    let child: ChildProcess;
    try {
      child = spawnDetached(spec.shellCmd, [...spec.shellArgs, spec.command], {
        cwd: spec.cwd, env: spec.env, stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e: any) {
      return { ok: false, reason: 'spawn-failed', detail: e?.message ?? String(e) };
    }
    try {
      const run = this.register({
        toolUseId: spec.toolUseId, command: spec.command, description: spec.description, cwd: spec.cwd, child,
        startedAt: Date.now(), seedLog: null, recent: '', logPath: null, logStream: null, captureEnv: false,
      }, { detached: false, explicit: true });
      return { ok: true, run, runningExplicit: running.length + 1 };
    } catch (e: any) {
      // An unregistered child is still ours to stop; report a setup failure, never an ownerless id.
      child.on('error', () => {}); // late spawn errors cannot crash main
      if (child.exitCode === null && child.signalCode === null) killTree(child, { graceMs: 0 });
      return { ok: false, reason: 'spawn-failed', detail: e?.message ?? String(e) };
    }
  }

  // Adopts bash.ts's process. Never refused: a working build is not killed over the cap.
  adopt(spec: ShellAdoptSpec): ShellRun {
    return this.register(spec, { detached: true, explicit: false });
  }

  private register(spec: ShellAdoptSpec, flags: { detached: boolean; explicit: boolean }): ShellRun {
    const shellId = this.mintId();
    let { logPath, logStream } = spec;
    if (!logStream || !logPath) {
      // Open at spawn, not lazily like a foreground spill: the card's log path is promised immediately.
      const dir = spillDirFor(this.sessionId);
      fs.mkdirSync(dir, { recursive: true });
      logPath = path.join(dir, `bash-${Date.now()}-${shellId}.txt`);
      logStream = fs.createWriteStream(logPath);
      // Opening is async, so an EACCES can arrive early; keep the tail as fallback.
      logStream.on('error', () => {});
      // Sweep here too: background-only users never trigger bash.ts's foreground sweep.
      sweepOldSpillFilesOnce();
    }
    // A write error must never crash the main process.
    logStream.on('error', () => { /* the in-memory ring is the fallback — see read() */ });
    let resolveExited: () => void = () => {};
    const exited = new Promise<void>((res) => { resolveExited = res; });
    const run: ShellRun = {
      shellId, toolUseId: spec.toolUseId, command: spec.command, description: spec.description, cwd: spec.cwd, child: spec.child,
      logPath, logStream, tail: [], partial: '', lastReadBytes: 0, captureEnv: spec.captureEnv,
      startedAt: spec.startedAt, status: 'running', detached: flags.detached, explicit: flags.explicit, leftover: spec.leftover,
      // From acceptedToolCallIds (acceptance can precede this object), never from bare delivery.
      admin: !spec.leftover && this.acceptedToolCallIds.has(spec.toolUseId),
      reported: false, exited, resolveExited, lineSeq: 0, capSeq: -1, ringReadSeq: 0, logPending: 0, logWaiters: [], logDone: null, changeTimer: null,
      longRunTimers: [],
    };
    // For both start() and adopt(): registerPid is idempotent, so no future caller can forget it.
    if (spec.child.pid) void this.runningCalls.registerPid(spec.child.pid, { sessionId: this.sessionId, toolCallId: spec.toolUseId });
    // Measured from startedAt, so an adopted hand-off counts its foreground time.
    // unref'd: a pending mark must not hold quit.
    for (const ms of this.longRunNoticeMs) {
      const delay = Math.max(0, ms - (Date.now() - spec.startedAt));
      const t = setTimeout(() => {
        if (run.status !== 'running') return;
        // Before the notice, so the light is released when the assistant is told.
        if (!run.stillRunningNoticed) { run.stillRunningNoticed = true; this.emitChangeNow(run); }
        this.emit('long-running', run, Date.now() - run.startedAt);
      }, delay);
      t.unref();
      run.longRunTimers.push(t);
    }
    // bash.ts's headBuf is raw: strip, or the seeded half of the log keeps colour codes.
    if (spec.seedLog && !spec.logStream) this.writeLog(run, stripAnsi(normalizeNewlines(spec.seedLog)));
    if (spec.recent) {
      this.ingest(run, spec.recent, false);
      // seedLog is already written: don't glue its held-back \r or half code onto the first live chunk.
      run.rawCarry = '';
    }
    this.runs.set(shellId, run);
    // Record at once; the process-identity stamp follows async.
    this.persist(run, true);
    if (spec.child.pid) {
      void processStartStamp(spec.child.pid).then((stamp) => {
        if (stamp && run.status === 'running') { run.procStart = stamp; this.persist(run, true); }
      });
    }
    // Decode as a stream so multi-byte characters split across chunks stay whole.
    // Optional call: already-decoded streams and test doubles.
    spec.child.stdout?.setEncoding?.('utf8');
    spec.child.stderr?.setEncoding?.('utf8');
    spec.child.stdout?.on('data', (d) => this.ingest(run, String(d), true));
    spec.child.stderr?.on('data', (d) => this.ingest(run, String(d), true));
    spec.child.on('error', (err) => {
      this.ingest(run, `Failed to start shell: ${err.message}\n`, true);
      this.onExit(run, null, null);
    });
    if (spec.leftover && spec.child.pid) {
      this.watchLeftover(run, spec.child.pid);
      this.emitChangeNow(run);
      return run;
    }
    spec.child.on('exit', (code, signal) => {
      // See EXIT_DRAIN_GRACE_MS.
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const settle = () => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        this.onExit(run, code, signal);
      };
      if (!spec.child.stdout && !spec.child.stderr) { settle(); return; } // nothing to drain
      spec.child.once('close', settle);
      timer = setTimeout(settle, EXIT_DRAIN_GRACE_MS);
      timer.unref();
    });
    // Already dead when adopted: settle now.
    if (spec.child.exitCode !== null || spec.child.signalCode !== null) this.onExit(run, spec.child.exitCode, spec.child.signalCode);
    else this.emitChangeNow(run);
    return run;
  }

  private watchLeftover(run: ShellRun, pid: number): void {
    const settle = () => {
      if (groupAlive(pid)) return;
      clearInterval(timer);
      this.onExit(run, run.child.exitCode, run.child.signalCode);
    };
    // 'close' is the prompt end (all output read); the poll covers a group that closed its output earlier.
    run.child.once('close', settle);
    const timer = setInterval(settle, LEFTOVER_POLL_MS);
    timer.unref();
  }

  private mintId(): string {
    let id: string;
    do { id = `sh-${randomBytes(2).toString('hex')}`; } while (this.runs.has(id) || this.restored.has(id));
    return id;
  }

  private writeLog(run: ShellRun, text: string): void {
    if (run.logDone || run.logStream.destroyed) return;
    run.logPending += 1;
    // Capped so an endless command cannot fill disk or memory; BashOutput then reads the ring.
    const r = writeSpillCapped(run.logStream, text, () => {
      run.logPending -= 1;
      if (run.logPending === 0) { const w = run.logWaiters.splice(0); for (const fn of w) fn(); }
    });
    if (r === 'dropped') run.logPending -= 1; // nothing was queued, so nothing to wait for
    else if (r === 'marker') run.capSeq = run.lineSeq;
  }

  // Makes a byte-offset read honest while the stream is open.
  private flushLog(run: ShellRun): Promise<void> {
    if (run.logDone) return run.logDone;
    if (run.logPending === 0) return Promise.resolve();
    return new Promise((res) => run.logWaiters.push(res));
  }

  private ingest(run: ShellRun, raw: string, live: boolean): void {
    // A chunk can end inside a colour code or between \r and \n: hold the unfinished end for the next one.
    raw = (run.rawCarry ?? '') + raw;
    const cut = /(?:\x1b\[[0-9;?]*[ -/]*|\x1b\][^\x07\x1b]*\x1b?|\x1b|\r)$/.exec(raw);
    run.rawCarry = cut && cut[0].length <= 512 ? cut[0] : '';
    if (run.rawCarry) raw = raw.slice(0, raw.length - run.rawCarry.length);
    const text = stripAnsi(normalizeNewlines(raw));
    if (live) this.writeLog(run, text);
    const lines = (run.partial + text).split('\n');
    run.partial = lines.pop() ?? '';
    // Flush a huge line with no newline.
    if (run.partial.length > MAX_PARTIAL_CHARS) { lines.push(run.partial); run.partial = ''; }
    for (const line of lines) { run.tail.push(line); run.lineSeq++; }
    if (run.tail.length > RING_LINES) run.tail.splice(0, run.tail.length - RING_LINES);
    if (live) this.scheduleChange(run);
  }

  private onExit(run: ShellRun, code: number | null, signal: NodeJS.Signals | null): void {
    if (run.status !== 'running') return;
    run.endedAt = Date.now();
    // The pid no longer owns a live call: unregister, run forget if it was the last, wipe any unused
    // up-front password, clear admin.
    if (run.child.pid) this.runningCalls.unregister(run.child.pid);
    forgetOnCallExit(this.runningCalls, run.toolUseId);
    this.wipeUpfront?.(run.toolUseId);
    run.admin = false;
    this.acceptedToolCallIds.delete(run.toolUseId);
    for (const t of run.longRunTimers.splice(0)) clearTimeout(t);
    if (run.stopReason) {
      run.status = 'stopped';
    } else {
      run.status = 'exited';
      if (code !== null) run.exitCode = code;
      else if (signal) run.signal = signal;
    }
    // Output is over: a held lone \r is a line break; an unfinished colour code is dropped.
    if (run.rawCarry === '\r') this.ingest(run, '\n', true);
    run.rawCarry = '';
    // lineSeq lets the capped-log fallback tell new ring lines from old.
    if (run.partial) { run.tail.push(run.partial); run.lineSeq++; run.partial = ''; if (run.tail.length > RING_LINES) run.tail.shift(); }
    const logClosed = new Promise<void>((res) => {
      if (run.logStream.destroyed) return res();
      run.logStream.end(() => res());
    });
    // Part of logDone so no BashOutput after exit can still see the env file.
    run.logDone = run.captureEnv ? Promise.all([logClosed, this.unlinkEnvFile(run)]).then(() => undefined) : logClosed;
    // The real outcome goes to disk now.
    this.persist(run, true);
    this.emitChangeNow(run);
    run.resolveExited();
    this.emit('exit', run);
  }

  // bash.ts's finish() never ran for a handed-off call, so delete its env temp file here.
  private async unlinkEnvFile(run: ShellRun): Promise<void> {
    for (let i = run.tail.length - 1; i >= 0; i--) {
      const line = run.tail[i];
      if (!line.startsWith(ENV_SENTINEL)) continue;
      const file = line.slice(ENV_SENTINEL.length).trim();
      // Never rejects: logDone must still settle.
      if (file) await fs.promises.unlink(file).catch(() => { /* already gone */ });
      return;
    }
  }

  private scheduleChange(run: ShellRun): void {
    if (run.changeTimer) return;
    run.changeTimer = setTimeout(() => {
      run.changeTimer = null;
      this.emit('change', this.toView(run));
      this.persist(run, false); // output refresh of the saved tail — throttled by the sidecar
    }, CHANGE_DEBOUNCE_MS);
  }

  private emitChangeNow(run: ShellRun): void {
    if (run.changeTimer) { clearTimeout(run.changeTimer); run.changeTimer = null; }
    this.emit('change', this.toView(run));
  }

  /** The last `lines` lines, sentinel lines removed. */
  tailText(run: ShellRun, lines: number): string {
    const all = run.partial ? [...run.tail, run.partial] : run.tail;
    return stripSentinelLines(all.slice(-lines).join('\n'));
  }

  toView(run: ShellRun): ShellRunView {
    return {
      toolUseId: run.toolUseId, shellId: run.shellId, status: run.status,
      exitCode: run.exitCode, stopReason: run.stopReason, detached: run.detached,
      admin: run.admin,
      startedAt: run.startedAt, endedAt: run.endedAt,
      tail: this.tailText(run, WIRE_TAIL_LINES), logPath: run.logPath,
      // For a card that never saw the tool call, plus the foreign signal's name.
      command: run.command, description: run.description, signal: run.signal,
      ...(run.stillRunningNoticed ? { stillRunningNoticed: true as const } : {}),
    };
  }

  private persist(run: ShellRun, urgent: boolean): void {
    if (!this.sidecar) return;
    this.sidecar.upsert({
      shellId: run.shellId, toolUseId: run.toolUseId, command: run.command, description: run.description, cwd: run.cwd,
      status: run.status, exitCode: run.exitCode, signal: run.signal, stopReason: run.stopReason, detached: run.detached,
      startedAt: run.startedAt, endedAt: run.endedAt, logPath: run.logPath, tail: this.tailText(run, WIRE_TAIL_LINES),
      pid: run.child.pid, procStart: run.procStart, ownerInstance: OWNER.instanceId,
    }, urgent);
  }

  // The saved list loads in the background; BashOutput/KillShell await this so an early lookup
  // sees it. Never rejects.
  restoreReady: Promise<void> = Promise.resolve();

  private restoredView(r: RestoredRun): ShellRunView { return persistedToView(r.rec); }

  /** Views of commands carried over from a previous run (see restoreFrom). */
  restoredViews(): ShellRunView[] { return [...this.restored.values()].map((r) => this.restoredView(r)); }

  /** One command carried over from a previous run, as a view (undefined if none by that id). */
  getRestored(shellId: string): ShellRunView | undefined {
    const e = this.restored.get(shellId);
    return e ? this.restoredView(e) : undefined;
  }

  /** 'running' | 'exited' | 'stopped' for a live OR restored command, else undefined. */
  statusOf(shellId: string): ShellRun['status'] | undefined {
    return this.runs.get(shellId)?.status ?? this.restored.get(shellId)?.rec.status;
  }

  // A record still "running" was written by a dead process, so judge it against the machine:
  // group verified alive -> re-attach; alive but unverifiable (no /proc) -> `maybeStillRunning`,
  // never signalled; gone -> `exitUnknown`. None stream output (`restored: true`).
  async restoreFrom(records: PersistedShellRun[]): Promise<ShellRunView[]> {
    const out: ShellRunView[] = [];
    for (const rec0 of records) {
      if (this.runs.has(rec0.shellId) || this.restored.has(rec0.shellId)) continue;
      const judged = await classifyPersisted(rec0);
      if (!judged) continue;
      const { rec, watch } = judged;
      if (rec !== rec0) this.sidecar?.upsert(rec, true); // a running record resolved to "ended": save that
      const entry: RestoredRun = { rec };
      this.restored.set(rec.shellId, entry);
      if (watch) this.watchOrphan(entry);
      const view = this.restoredView(entry);
      out.push(view);
      this.emit('change', view);
    }
    return out;
  }

  private watchOrphan(entry: RestoredRun): void {
    entry.watcher = setInterval(() => {
      if (entry.rec.pid && groupAlive(entry.rec.pid)) return;
      this.finishRestored(entry);
    }, ORPHAN_POLL_MS);
    entry.watcher.unref();
  }

  /** A re-attached command's group is gone: record how it ended as far as we know. */
  private finishRestored(entry: RestoredRun): void {
    if (entry.watcher) { clearInterval(entry.watcher); entry.watcher = undefined; }
    if (entry.rec.status !== 'running') return;
    entry.rec = entry.stopReason
      ? { ...entry.rec, status: 'stopped', stopReason: entry.stopReason, endedAt: Date.now() }
      : { ...entry.rec, status: 'exited', exitUnknown: true, endedAt: Date.now() };
    this.sidecar?.upsert(entry.rec, true);
    this.emit('change', this.restoredView(entry));
  }

  // Record acceptance first (a run registered later must still come up admin), then flip a live run.
  markAdmin(toolUseId: string): void {
    this.acceptedToolCallIds.add(toolUseId);
    for (const run of this.runs.values()) {
      if (run.toolUseId !== toolUseId || run.status !== 'running' || run.admin) continue;
      run.admin = true;
      this.emitChangeNow(run);
    }
  }

  // onExit only clears runs registered here; bash.ts calls this on foreground exits so the common
  // case does not leak a Set entry per approved admin command.
  clearAccepted(toolUseId: string): void {
    this.acceptedToolCallIds.delete(toolUseId);
  }

  // The log's byte length at the last read is the cursor. Positional and bounded: past
  // READ_MAX_BYTES the newest bytes are returned, `truncated` is set, and the cursor still advances.
  async read(shellId: string): Promise<{ run: ShellRun; text: string; truncated: boolean } | undefined> {
    const run = this.runs.get(shellId);
    if (!run) return undefined;
    // Serialized per run, or parallel BashOutput calls read from the same cursor twice.
    const prev = this.readChains.get(run) ?? Promise.resolve();
    const next = prev.then(() => this.readOnce(run));
    this.readChains.set(run, next.catch(() => undefined));
    return next;
  }

  private async readOnce(run: ShellRun): Promise<{ run: ShellRun; text: string; truncated: boolean }> {
    await this.flushLog(run);
    let fh: fs.promises.FileHandle | undefined;
    let text = '';
    let truncated = false;
    let size = run.lastReadBytes;
    try {
      // fs.promises: sync IO here froze every window.
      fh = await fs.promises.open(run.logPath, 'r');
      size = (await fh.stat()).size;
      const pending = Math.max(0, size - run.lastReadBytes);
      const want = Math.min(pending, READ_MAX_BYTES);
      truncated = pending > want;
      if (want > 0) {
        const buf = Buffer.alloc(want);
        const { bytesRead } = await fh.read(buf, 0, want, size - want);
        text = buf.toString('utf8', 0, bytesRead);
        // A bounded read can start mid-line.
        if (truncated) text = text.slice(text.indexOf('\n') + 1);
      }
    } catch {
      // The log is best-effort: fall back to the in-memory ring.
      text = run.lastReadBytes === 0 ? this.tailText(run, RING_LINES) : '';
    } finally {
      if (fh !== undefined) { try { await fh.close(); } catch { /* already closed */ } }
    }
    run.lastReadBytes = size;
    // A capped log stops growing: serve newer output from the ring.
    if (isSpillCapped(run.logStream)) {
      const from = Math.max(run.capSeq, run.ringReadSeq);
      const have = run.tail.length;
      const newCount = run.lineSeq - from;
      if (newCount > 0) {
        if (newCount > have) truncated = true;
        text += run.tail.slice(have - Math.min(newCount, have)).join('\n') + '\n';
      }
      run.ringReadSeq = run.lineSeq;
    }
    return { run, text: stripSentinelLines(text), truncated };
  }

  // Reason recorded BEFORE the signal so the exit handler labels it 'stopped'.
  async kill(shellId: string, reason: ShellStopReason, opts: { graceMs?: number } = {}): Promise<KillResult> {
    const run = this.runs.get(shellId);
    if (!run) return this.killRestored(shellId, reason, opts);
    if (run.status !== 'running') return { ok: false, run };
    run.stopReason = reason;
    killTree(run.leftover && run.child.pid ? groupHandle(run.child.pid) : run.child, opts);
    await Promise.race([run.exited, new Promise<void>((res) => { setTimeout(res, KILL_WAIT_MS).unref(); })]);
    return { ok: true, run };
  }

  // Only for records judgeOrphan proved ours.
  private async killRestored(shellId: string, reason: ShellStopReason, opts: { graceMs?: number }): Promise<KillResult> {
    const entry = this.restored.get(shellId);
    if (!entry || entry.rec.status !== 'running' || !entry.rec.pid) return { ok: false };
    const pid = entry.rec.pid;
    // Re-check the start stamp: the pid may since belong to another process, which must not be signalled.
    if (entry.rec.procStart && process.platform === 'linux') {
      const now = await processStartStamp(pid);
      if (now !== undefined && now !== entry.rec.procStart) { this.finishRestored(entry); return { ok: false }; }
    }
    entry.stopReason = reason;
    killTree(groupHandle(pid), opts);
    const deadline = Date.now() + KILL_WAIT_MS;
    while (groupAlive(pid) && Date.now() < deadline) await new Promise<void>((res) => setTimeout(res, 50));
    if (!groupAlive(pid)) this.finishRestored(entry);
    return { ok: true };
  }

  async killAll(reason: ShellStopReason, opts: { graceMs?: number } = {}): Promise<void> {
    const orphans = [...this.restored.values()].filter((r) => r.rec.status === 'running').map((r) => this.killRestored(r.rec.shellId, reason, opts));
    const running = this.list().filter((r) => r.status === 'running');
    // What a finished command left behind may be an app with unsaved work (`editor notes.txt &`), so closing
    // a chat or quitting leaves it alone; only Stop or KillShell ends it. Nobody is left to tell about it.
    for (const run of running.filter((r) => r.leftover)) {
      run.reported = true;
      for (const t of run.longRunTimers.splice(0)) clearTimeout(t);
    }
    await Promise.all([...running.filter((r) => !r.leftover).map((r) => this.kill(r.shellId, reason, opts)), ...orphans]);
  }
}
