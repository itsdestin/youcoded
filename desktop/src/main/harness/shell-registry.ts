// ShellRegistry (G-1 background Bash, spec §5.1–5.3): the ONE owner of every
// native Bash command that outlives its call — started with
// run_in_background, or handed off when a foreground call reached its time
// limit. One per session; NativeSessionHost owns its lifetime (see the
// shellRegistries map there) and HarnessSession hands it to tools as
// ctx.shells. Everything a run produces goes to an on-disk log from the
// first byte; a 200-line ring stays in memory for the finished notice and
// BashOutput; the card gets the last 40 lines over the wire.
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
import { forgetOnCallExit } from './askpass/admin-forget';
import { OWNER } from './specialists/delegation-ledger';
import { groupAlive, judgeOrphan, processStartStamp, type PersistedShellRun, type ShellPersistence } from './shell-sidecar';

/** Explicit background starts allowed at once. Hand-offs never count (D5). */
export const MAX_EXPLICIT_RUNNING = 5;
/** Lines kept main-side per run — enough for the 50-line finished notice with margin. */
export const RING_LINES = 200;
/** After a child's `exit`, how long to wait for its stdio `close` before settling
 *  the run anyway. WHY: `exit` fires before the last stdout chunk is delivered, so
 *  settling on it lost the final line of output (macOS CI, 2026-09-16). Settling on
 *  `close` alone would hang on `sleep 100 &` — a grandchild keeps the pipe open. */
export const EXIT_DRAIN_GRACE_MS = 200;
/** Lines sent to the card per 'change' event (review G: the wire is a phone on cellular). */
export const WIRE_TAIL_LINES = 40;
/** Lines quoted in the finished notice. */
export const NOTICE_TAIL_LINES = 50;
/** SIGTERM first, SIGKILL this long after. */
export const TERM_GRACE_MS = 2_000;
/** How long KillShell waits for the exit before reporting. */
export const KILL_WAIT_MS = 5_000;
/** ≤4 'change' events per second per run. */
export const CHANGE_DEBOUNCE_MS = 250;
/** How long a run may go before the model is told it is STILL running — once
 *  at each mark, as a plain notice at the next idle boundary (the same lane a
 *  finished notice rides). WHY (Destin, 2026-09-07, hit live): a model that
 *  started a build in the background and heard nothing polled BashOutput 150
 *  times on a hung command. The finished notice cannot help while nothing
 *  finishes; this is the proactive half. Two marks, not a repeating timer:
 *  a genuinely long job (a 40-minute test suite) must not nag every five
 *  minutes, and a hung one is obvious by the second mark. */
export const LONG_RUN_NOTICE_MS: readonly number[] = [5 * 60_000, 15 * 60_000];
/** Most bytes one read() returns. A 20-minute build's log runs to hundreds of
 *  MB; reading all of it into the main process to slice off the tail is how you
 *  wedge the app (2026-08-28 review). 1 MB is far more than the 200 lines
 *  BashOutput shows, so nothing the model can see is lost by this bound. */
export const READ_MAX_BYTES = 1_000_000;
/** Hard ceiling on the unfinished last line, after \r normalization — a single
 *  genuinely enormous line (minified JSON, a base64 blob) is flushed as a line
 *  rather than held in memory forever. */
const MAX_PARTIAL_CHARS = 64_000;

export interface ShellRun {
  shellId: string;
  toolUseId: string;
  command: string;
  /** The Bash call's one-line description, when it had one (card + restart record). */
  description?: string;
  cwd: string;
  child: ChildProcess;
  /** Linux process start stamp, read just after spawn — lets a restart prove a
   *  surviving process group is this command's and not a reused pid (D3). */
  procStart?: string;
  logPath: string;
  logStream: fs.WriteStream;
  /** Last RING_LINES complete lines (ANSI-stripped, sentinels included — filtered on read). */
  tail: string[];
  /** The unterminated final line, if any. */
  partial: string;
  /** Raw end of the previous pipe chunk held back because it may be half of a
   *  colour/title code or a lone \r (CRLF split across chunks). */
  rawCarry?: string;
  /** Where the previous BashOutput read ended (byte offset into the log). */
  lastReadBytes: number;
  /** persistent_env was requested on the call that got handed off: unlink the
   *  env temp file the probe names when the command exits (D6). */
  captureEnv: boolean;
  startedAt: number;
  endedAt?: number;
  status: 'running' | 'exited' | 'stopped';
  exitCode?: number;
  /** Set when the process died from a signal we did not send (exitCode stays unset). */
  signal?: string;
  stopReason?: ShellStopReason;
  /** Handed off at its time limit rather than started in the background. */
  detached: boolean;
  /** admin-password design §7: true once a delivered password for this
   *  call's admin sudo was ACCEPTED (no re-ask within ~1s) — cleared when
   *  the run exits. Review fix T5-4: seeded ONLY from
   *  `acceptedToolCallIds` (the "accepted" signal), NEVER from
   *  RunningCalls.markGranted's bare delivery — a delivery that turns out
   *  wrong must never show "Running as admin" for the window before sudo
   *  re-asks. `acceptedToolCallIds` still covers the up-front-then-handed-
   *  off race (acceptance can arrive before this run object even exists). */
  admin: boolean;
  /** Counts toward the cap (D5). */
  explicit: boolean;
  /** The host queued the finished notice (set by the host, never here). */
  reported: boolean;
  /** Resolves when the process has exited. */
  exited: Promise<void>;
  // internals
  resolveExited: () => void;
  /** Total lines ever pushed to `tail` (counts lines the ring has since dropped). */
  lineSeq: number;
  /** lineSeq at the moment the log file hit its size cap (-1 = not capped). */
  capSeq: number;
  /** lineSeq up to which BashOutput has already handed out ring lines. */
  ringReadSeq: number;
  logPending: number;
  logWaiters: Array<() => void>;
  logDone: Promise<void> | null;
  changeTimer: NodeJS.Timeout | null;
  /** The LONG_RUN_NOTICE_MS timers still pending; cleared on exit. */
  longRunTimers: NodeJS.Timeout[];
  /** The first of those marks has passed (ShellRunView.stillRunningNoticed). */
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
  /** The SAME process bash.ts spawned — never restarted. */
  child: ChildProcess;
  startedAt: number;
  /** Everything captured so far when no spill stream exists yet (bash.ts's headBuf). */
  seedLog: string | null;
  /** The most recent output (bash.ts's tailBuf) — seeds the tail ring. */
  recent: string;
  /** bash.ts's open spill stream + path, when the output already overflowed. */
  logPath: string | null;
  logStream: fs.WriteStream | null;
  captureEnv: boolean;
}

export type ShellStartResult =
  | { ok: true; run: ShellRun; runningExplicit: number }
  | { ok: false; reason: 'cap'; running: string[] }
  | { ok: false; reason: 'spawn-failed'; detail: string };

/** `run` is absent when the stopped command was one restored after a restart
 *  (it has no live process object in this registry). */
export type KillResult = { ok: true; run?: ShellRun } | { ok: false; run?: ShellRun };

/** A command carried over from a previous app run (audit D2/D3): its record from
 *  disk, plus — only when its process group was verified still alive — the poll
 *  that notices when it ends. */
interface RestoredRun { rec: PersistedShellRun; watcher?: NodeJS.Timeout; stopReason?: ShellStopReason }
/** How often a re-attached orphan is checked for having ended. */
const ORPHAN_POLL_MS = 2_000;

/** A saved record as the card sees it. `restored` says its output no longer streams. */
function persistedToView(p: PersistedShellRun): ShellRunView {
  return {
    toolUseId: p.toolUseId, shellId: p.shellId, status: p.status, exitCode: p.exitCode, stopReason: p.stopReason,
    detached: p.detached, startedAt: p.startedAt, endedAt: p.endedAt, tail: p.tail, logPath: p.logPath,
    command: p.command, description: p.description, signal: p.signal,
    restored: true, exitUnknown: p.exitUnknown, maybeStillRunning: p.maybeStillRunning,
  };
}

/** Judge one saved record against the machine (see ShellRegistry.restoreFrom).
 *  null = skip it (a running record written by THIS process: another registry here owns it).
 *  `rec` is the same object when nothing changed. */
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

/** Read-only version for a conversation that is not live on this host (D4):
 *  the same verdicts, no watchers, nothing written, nothing signalled. */
export async function persistedRunViews(records: PersistedShellRun[]): Promise<ShellRunView[]> {
  const out: ShellRunView[] = [];
  for (const rec of records) {
    const judged = await classifyPersisted(rec);
    // viewOnly: no registry here owns it, so killShell would refuse — screens hide Stop (review F1).
    if (judged) out.push({ ...persistedToView(judged.rec), viewOnly: true });
  }
  return out;
}

/** What the iPhone build plugs in: runs one command in the app's built-in shell and returns a child-process-shaped
 *  handle (stdout, stderr, kill(), exitCode, signalCode, 'exit' then 'close'; no pid). */
export type InAppSpawner = (command: string, opts: SpawnOptions) => ChildProcess;
let inAppSpawner: InAppSpawner | null = null;
/** Called once by the iPhone backend at start-up (ios/runtime/shell/register.ts). Nothing on desktop or Android calls it. */
export function setInAppSpawner(fn: InAppSpawner | null): void {
  inAppSpawner = fn;
}

/** spawn() in its own process group on POSIX. Why: a plain spawn puts the
 *  shell in OUR group, so a kill reaches only the outer bash and a `node` it
 *  started lives on (spec §1 — today's Escape orphans grandchildren). Windows
 *  has no groups worth using here; killTree walks the tree with taskkill.
 *
 *  Two signatures for one implementation so callers keep the stream types they
 *  had: a caller that does not name `stdio` gets Node's default all-pipes shape
 *  (non-null stdout/stderr), which is what bash.ts relies on. Without the
 *  overload, swapping spawn() for spawnDetached() silently widened every
 *  `child.stdout` to `Readable | null`. */
export function spawnDetached(cmd: string, args: string[], opts: SpawnOptionsWithoutStdio): ChildProcessWithoutNullStreams;
export function spawnDetached(cmd: string, args: string[], opts: SpawnOptions): ChildProcess;
export function spawnDetached(cmd: string, args: string[], opts: SpawnOptions): ChildProcess {
  // WHY (iPhone app, card #89): an iPhone may not start any program, so a command there runs inside the app's own
  // built-in shell instead. That shell is not part of this (desktop) code: the iPhone build hands it in through
  // setInAppSpawner (ios/runtime/shell/). Everything else — time limits, background runs, the Stop button — keeps
  // using this one function, so it needs no iPhone version. The last argument is the command text, as with `bash -c`.
  if (!canRunPrograms()) {
    if (!inAppSpawner) throw new Error('this device has no way to run commands');
    return inAppSpawner(args[args.length - 1] ?? '', opts) as ChildProcessWithoutNullStreams;
  }
  return spawn(cmd, args, { ...opts, windowsHide: true, detached: process.platform !== 'win32' });
}

/** Kill the whole process family. POSIX: SIGTERM to the group, SIGKILL after
 *  `graceMs` (0 = SIGKILL at once). Windows: `taskkill /PID <pid> /T /F`,
 *  falling back to child.kill() if taskkill itself cannot start. Returns
 *  immediately — callers that need the exit await `run.exited`. */
export function killTree(child: ChildProcess, opts: { graceMs?: number } = {}): void {
  const pid = child.pid;
  if (!pid) {
    // WHY (iPhone): the built-in shell has no process id; ending its worker thread (child.kill()) is the whole kill.
    // Only on a device that cannot run programs: elsewhere a missing pid means "never started", where nothing is done.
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
    // -pid = the whole group. ESRCH/EPERM (group already gone, or a child that
    // was not spawned detached) falls back to the single process.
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

/** `running · 3m 02s` / `exited 0 · 3m 02s` / `stopped (by you) · 3m 02s` — the
 *  model-facing state phrase BashOutput and KillShell both use. */
export function stateText(run: Pick<ShellRun, 'status' | 'exitCode' | 'signal' | 'stopReason' | 'startedAt' | 'endedAt'>, now = Date.now()): string {
  const elapsed = elapsedOf(run, now);
  if (run.status === 'running') return `running · ${elapsed}`;
  if (run.status === 'stopped') return `stopped (${STOP_WORDS[run.stopReason ?? 'user']}) · ${elapsed}`;
  const code = run.exitCode ?? (run.signal ? `? (killed by ${run.signal})` : '?');
  return `exited ${code} · ${elapsed}`;
}

/** How a command carried over from before an app restart reads to the MODEL.
 *  WHY (card #220): BashOutput/KillShell only knew this session's live commands, so
 *  asking about an id from before a restart got "No background command ... none" —
 *  false, because the command existed and we know (or honestly do not know) how it
 *  ended. These words keep "exit code unknown" and "may still be running" distinct
 *  from a plain exit, matching what the chat cards say. */
export function restoredStateText(v: ShellRunView, now = Date.now()): string {
  if (v.maybeStillRunning) return `ended while the app was closed, and may still be running (it cannot be stopped from here) · exit code unknown`;
  if (v.exitUnknown) return `ended while the app was closed · exit code unknown`;
  return stateText(v, now);
}

/** The one-line-per-command list the model reads, in BashOutput's list mode and in the task list:
 *  commands from before a restart first, then this session's. WHY one function (card #220): the two
 *  places must never disagree, and keeping it here keeps the big session host file from growing. */
export function shellListLines(reg: Pick<ShellRegistry, 'list' | 'restoredViews'> | undefined): string[] {
  const short = (c: string) => (c.length > 60 ? `${c.slice(0, 55)}…` : c);
  return [
    ...(reg?.restoredViews() ?? []).map((r) => `${r.shellId} · ${restoredStateText(r)} · ${short(r.command ?? '')}`),
    ...(reg?.list() ?? []).map((r) => `${r.shellId} · ${stateText(r)} · ${short(r.command)}`),
  ];
}

/** The §4.4 finished notice. A user Stop is reported too (the model must know
 *  its server is gone); KillShell's own result is its notice, so the host never
 *  asks for one in that case. */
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

/** The still-running notice: same header shape as the finished one so the
 *  model recognises the family, then what to do — and what NOT to do. */
export function formatLongRunningNotice(run: Pick<ShellRun, 'shellId' | 'command'>, elapsedMs: number): string {
  return `[Background command ${run.shellId} has been running for ${formatElapsed(elapsedMs)}]\n$ ${run.command}\n`
    + 'If that is within expectations, ignore this message. If it may be stuck, read its latest output with BashOutput '
    + 'or stop it with KillShell. You will still be told when it finishes; do not poll for it.';
}

export class ShellRegistry extends EventEmitter {
  private runs = new Map<string, ShellRun>();
  /** Per-run tail of in-flight read()s — see read(). WeakMap so a run's chain
   *  never outlives the run. */
  private readonly readChains = new WeakMap<ShellRun, Promise<unknown>>();
  private readonly longRunNoticeMs: readonly number[];

  private readonly runningCalls: RunningCalls;
  /** admin-password design §6/§11 task 5: only `wipeUpfront` — see
   *  ToolContext.adminPasswordService's own doc for why the tool layer and
   *  this registry both only ever need that one method. */
  private readonly wipeUpfront?: (toolCallId: string) => void;
  /** admin-password design §7, review fix T5-4: toolCallIds whose password
   *  was ACCEPTED (markAdmin's own signal), independent of whether a
   *  ShellRun for that call exists yet — the "accepted" event and this
   *  run's own registration can arrive in EITHER order (an up-front ask
   *  accepted moments before a hand-off/background-start, or the reverse),
   *  and `admin` must come from THIS Set either way, never from
   *  RunningCalls' mere-delivery bookkeeping (which says nothing about
   *  whether sudo actually accepted it). Cleared per-toolCallId on exit. */
  private readonly acceptedToolCallIds = new Set<string>();
  /** Where per-command records are saved for the next start (D2); absent in
   *  bare constructions (most tests) and for specialist children. */
  private readonly sidecar?: ShellPersistence;
  /** Commands restored from a previous run — separate from `runs` because they
   *  have no ChildProcess, log stream or ring, only a record (and maybe a pid). */
  private readonly restored = new Map<string, RestoredRun>();

  /** `longRunNoticeMs` is a test seam — production callers pass nothing and
   *  get LONG_RUN_NOTICE_MS. `runningCalls`/`wipeUpfront` are optional so
   *  every existing direct construction (shell-registry.test.ts and
   *  friends) keeps working unchanged; real wiring (native-session-host.ts)
   *  always supplies both, sharing the ONE RunningCalls instance
   *  tools/bash.ts's own foreground spawn path registers into. */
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

  /** Every run this session has had, oldest first — finished ones INCLUDED and
   *  never evicted. Why no cap: a finished run holds at most 200 short lines
   *  (tens of KB), while evicting one would make BashOutput answer "No
   *  background command sh-abcd" about a command that plainly existed — a
   *  false statement, which docs/error-message-standards.md forbids. The
   *  registry dies with the conversation, so nothing accumulates across them. */
  list(): ShellRun[] { return [...this.runs.values()]; }

  runningExplicitIds(): string[] {
    return this.list().filter((r) => r.explicit && r.status === 'running').map((r) => r.shellId);
  }

  /** Explicit background start (run_in_background). stdin is 'ignore' so a
   *  command that waits for input fails fast with its own error instead of
   *  hanging forever with no way to answer it (D4). */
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
      // WHY: a spawned but unregistered child is still ours to stop; give the
      // caller a real setup failure, never an id for a run no registry owns.
      child.on('error', () => {}); // late spawn errors cannot crash main
      if (child.exitCode === null && child.signalCode === null) killTree(child, { graceMs: 0 });
      return { ok: false, reason: 'spawn-failed', detail: e?.message ?? String(e) };
    }
  }

  /** Hand-off: the same process bash.ts already spawned, adopted
   *  in place. Never refused — a working build is not killed over a
   *  bookkeeping number (D5). */
  adopt(spec: ShellAdoptSpec): ShellRun {
    return this.register(spec, { detached: true, explicit: false });
  }

  private register(spec: ShellAdoptSpec, flags: { detached: boolean; explicit: boolean }): ShellRun {
    const shellId = this.mintId();
    let { logPath, logStream } = spec;
    if (!logStream || !logPath) {
      // Open at spawn, not lazily at the 4,000-char mark like a foreground
      // call's spill (review I1): a background command's full output must
      // exist on disk from its first byte — the card's log path is promised
      // the moment the run starts.
      const dir = spillDirFor(this.sessionId);
      fs.mkdirSync(dir, { recursive: true });
      logPath = path.join(dir, `bash-${Date.now()}-${shellId}.txt`);
      logStream = fs.createWriteStream(logPath);
      // WHY: opening is asynchronous; an EACCES can arrive before the sweep or
      // the registry's run listeners. Keep the tail as the fallback, not a crash.
      logStream.on('error', () => {});
      // The 7-day sweep used to fire only from bash.ts's foreground spill; a
      // user whose long commands all run in the background would never have
      // triggered it, and these logs would pile up forever (2026-08-28 review).
      sweepOldSpillFilesOnce();
    }
    // A write error must never crash the main process — the run keeps going
    // and BashOutput/the notice fall back to the in-memory tail.
    logStream.on('error', () => { /* the in-memory ring is the fallback — see read() */ });
    let resolveExited: () => void = () => {};
    const exited = new Promise<void>((res) => { resolveExited = res; });
    const run: ShellRun = {
      shellId, toolUseId: spec.toolUseId, command: spec.command, description: spec.description, cwd: spec.cwd, child: spec.child,
      logPath, logStream, tail: [], partial: '', lastReadBytes: 0, captureEnv: spec.captureEnv,
      startedAt: spec.startedAt, status: 'running', detached: flags.detached, explicit: flags.explicit,
      // design §7, review fix T5-4: seeded true when this call's password
      // was already ACCEPTED before this run object existed (an up-front
      // ask, accepted, then a hand-off or an explicit background start of
      // the SAME approved call) — from `acceptedToolCallIds`, never from a
      // bare delivery (RunningCalls.hasGranted), which says nothing about
      // whether sudo actually took it.
      admin: this.acceptedToolCallIds.has(spec.toolUseId),
      reported: false, exited, resolveExited, lineSeq: 0, capSeq: -1, ringReadSeq: 0, logPending: 0, logWaiters: [], logDone: null, changeTimer: null,
      longRunTimers: [],
    };
    // admin-password design §2.3: registered here for BOTH start() (a fresh
    // spawn) and adopt() (bash.ts already registered this same pid — this
    // simply overwrites with an equivalent entry, RunningCalls.register's
    // own documented idempotence) rather than branching on `flags.detached`,
    // so a future third caller of register() can never forget to.
    if (spec.child.pid) void this.runningCalls.registerPid(spec.child.pid, { sessionId: this.sessionId, toolCallId: spec.toolUseId });
    // Still-running marks (LONG_RUN_NOTICE_MS): measured from the run's own
    // startedAt, so an adopted hand-off that already ran two minutes in the
    // foreground reaches its first mark three minutes from now, not five.
    // unref'd — a pending mark must never hold the process open at quit.
    for (const ms of this.longRunNoticeMs) {
      const delay = Math.max(0, ms - (Date.now() - spec.startedAt));
      const t = setTimeout(() => {
        if (run.status !== 'running') return;
        // WHY before the notice (card #232): the light stops being held by this command at the same moment the assistant is told.
        if (!run.stillRunningNoticed) { run.stillRunningNoticed = true; this.emitChangeNow(run); }
        this.emit('long-running', run, Date.now() - run.startedAt);
      }, delay);
      t.unref();
      run.longRunTimers.push(t);
    }
    // stripAnsi, because bash.ts keeps headBuf RAW and strips only at write
    // time (its own spill does `stripAnsi(headBuf)`). Without this the seeded
    // half of a handed-off log carries colour codes while everything after it
    // is clean, and the model's first BashOutput reads `\x1b[1m\x1b[30m RUN`.
    if (spec.seedLog && !spec.logStream) this.writeLog(run, stripAnsi(normalizeNewlines(spec.seedLog)));
    if (spec.recent) {
      this.ingest(run, spec.recent, false);
      // WHY: seedLog already wrote this text to the log, so a trailing \r or half colour
      // code held back from it must not be glued onto the first live chunk (it would
      // add a stray blank line at the hand-off seam).
      run.rawCarry = '';
    }
    this.runs.set(shellId, run);
    // D2: record the start at once; the process-identity stamp follows (async) so
    // a later restart can tell a surviving group from a reused pid (D3).
    this.persist(run, true);
    if (spec.child.pid) {
      void processStartStamp(spec.child.pid).then((stamp) => {
        if (stamp && run.status === 'running') { run.procStart = stamp; this.persist(run, true); }
      });
    }
    // WHY: decode as a stream so a multi-byte character (accent, CJK, emoji) cut by a
    // pipe chunk boundary stays whole, instead of becoming two replacement marks in the
    // log, tail and notice. Optional call: already-decoded handed-off streams and test doubles.
    spec.child.stdout?.setEncoding?.('utf8');
    spec.child.stderr?.setEncoding?.('utf8');
    spec.child.stdout?.on('data', (d) => this.ingest(run, String(d), true));
    spec.child.stderr?.on('data', (d) => this.ingest(run, String(d), true));
    spec.child.on('error', (err) => {
      this.ingest(run, `Failed to start shell: ${err.message}\n`, true);
      this.onExit(run, null, null);
    });
    spec.child.on('exit', (code, signal) => {
      // WHY not onExit here directly: see EXIT_DRAIN_GRACE_MS. `close` arrives after
      // the pipes drain; the timer covers a grandchild that never lets them close.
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
    // Adopted after it already died (a race with the time limit) — settle now.
    if (spec.child.exitCode !== null || spec.child.signalCode !== null) this.onExit(run, spec.child.exitCode, spec.child.signalCode);
    else this.emitChangeNow(run);
    return run;
  }

  private mintId(): string {
    let id: string;
    do { id = `sh-${randomBytes(2).toString('hex')}`; } while (this.runs.has(id) || this.restored.has(id));
    return id;
  }

  private writeLog(run: ShellRun, text: string): void {
    if (run.logDone || run.logStream.destroyed) return;
    run.logPending += 1;
    // WHY capped: an endless command must not fill the disk or queue unwritten
    // output in memory. Once capped the file stops; BashOutput then reads new
    // output from the in-memory ring instead (see readOnce).
    const r = writeSpillCapped(run.logStream, text, () => {
      run.logPending -= 1;
      if (run.logPending === 0) { const w = run.logWaiters.splice(0); for (const fn of w) fn(); }
    });
    if (r === 'dropped') run.logPending -= 1; // nothing was queued, so nothing to wait for
    else if (r === 'marker') run.capSeq = run.lineSeq;
  }

  /** Resolves once every write issued so far is on disk — what makes a
   *  byte-offset read of the log honest while the stream is still open. */
  private flushLog(run: ShellRun): Promise<void> {
    if (run.logDone) return run.logDone;
    if (run.logPending === 0) return Promise.resolve();
    return new Promise((res) => run.logWaiters.push(res));
  }

  private ingest(run: ShellRun, raw: string, live: boolean): void {
    // WHY: a pipe chunk can end inside a colour code (ESC[3 | 1m) or between the \r
    // and \n of a Windows line ending. Stripping each chunk alone left junk like "[3"
    // in the log and turned CRLF into two newlines. Hold that unfinished end back
    // and glue it to the next chunk (capped so odd output cannot grow it unbounded).
    raw = (run.rawCarry ?? '') + raw;
    const cut = /(?:\x1b\[[0-9;?]*[ -/]*|\x1b\][^\x07\x1b]*\x1b?|\x1b|\r)$/.exec(raw);
    run.rawCarry = cut && cut[0].length <= 512 ? cut[0] : '';
    if (run.rawCarry) raw = raw.slice(0, raw.length - run.rawCarry.length);
    const text = stripAnsi(normalizeNewlines(raw));
    if (live) this.writeLog(run, text);
    const lines = (run.partial + text).split('\n');
    run.partial = lines.pop() ?? '';
    // A single line with no newline in sight (minified JSON, a base64 blob)
    // would otherwise sit in memory unbounded — flush it as a line instead.
    if (run.partial.length > MAX_PARTIAL_CHARS) { lines.push(run.partial); run.partial = ''; }
    for (const line of lines) { run.tail.push(line); run.lineSeq++; }
    if (run.tail.length > RING_LINES) run.tail.splice(0, run.tail.length - RING_LINES);
    if (live) this.scheduleChange(run);
  }

  private onExit(run: ShellRun, code: number | null, signal: NodeJS.Signals | null): void {
    if (run.status !== 'running') return;
    run.endedAt = Date.now();
    // admin-password design §2.3/§5/§6/§7: this run's own root pid no longer
    // owns a live call — unregister it, run the forget step if this was the
    // LAST granted call, wipe any up-front password this call's toolCallId
    // was still holding but never consumed, and clear the admin flag (the
    // strip disappears with the run — R12's "still running" framing).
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
    // WHY: output is over, so a held-back lone \r is a real line break; an unfinished
    // colour code is dropped rather than shown as junk.
    if (run.rawCarry === '\r') this.ingest(run, '\n', true);
    run.rawCarry = '';
    // WHY: lineSeq counts every line ever pushed so the capped-log fallback can tell new ring lines from old.
    if (run.partial) { run.tail.push(run.partial); run.lineSeq++; run.partial = ''; if (run.tail.length > RING_LINES) run.tail.shift(); }
    const logClosed = new Promise<void>((res) => {
      if (run.logStream.destroyed) return res();
      run.logStream.end(() => res());
    });
    // WHY folded into logDone (2026-09-24 blocking-calls B8): the env-file
    // delete is async now, and read() awaits logDone — so no BashOutput after
    // exit can observe the file still there, same as the old sync unlink.
    run.logDone = run.captureEnv ? Promise.all([logClosed, this.unlinkEnvFile(run)]).then(() => undefined) : logClosed;
    // D2: the real outcome (exit code / signal / who stopped it) goes to disk now.
    this.persist(run, true);
    this.emitChangeNow(run);
    run.resolveExited();
    this.emit('exit', run);
  }

  /** D6: the persistent_env temp file the probe wrote when the handed-off
   *  command finally exited — bash.ts's finish() never ran for this call, so
   *  nobody else will delete it. */
  private async unlinkEnvFile(run: ShellRun): Promise<void> {
    for (let i = run.tail.length - 1; i >= 0; i--) {
      const line = run.tail[i];
      if (!line.startsWith(ENV_SENTINEL)) continue;
      const file = line.slice(ENV_SENTINEL.length).trim();
      // WHY async (2026-09-24 blocking-calls B8): runs on the child's exit
      // event, which must not hold the main thread. Never rejects: a missing
      // file is fine, and logDone must still settle.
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
      // D5: enough for a card/list that never saw the tool call, and an honest
      // reason when the process was killed by a signal we did not send.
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

  /** WHY (card #220 item 3): the saved list loads in the background right after a chat reopens. The
   *  assistant's BashOutput/KillShell lookups await this first, so a question asked in that first moment
   *  sees the saved commands instead of answering "No background command". Resolved (never rejects). */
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

  /** Audit D2/D3: take in the records a previous app run saved. A finished
   *  record keeps its real outcome. A record that still said "running" was
   *  written by a process that is gone, so it is judged against the machine:
   *   - its process group is alive and verifiably the same -> still running,
   *     re-attached: a poll notices its end and Stop signals the group;
   *   - alive but unverifiable (no /proc on this OS) -> reported ended with
   *     `maybeStillRunning`, never signalled;
   *   - gone -> ended, `exitUnknown` (we were not watching when it finished).
   *  Output no longer streams for these (the pipe died with the old app), which
   *  every returned view says with `restored: true`. Emits a change per view. */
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

  /** admin-password design §7: called from AdminPasswordService's
   *  "accepted" signal (native-session-host.ts's `attachAdminPassword`
   *  wiring). Review fix T5-4: records the acceptance into
   *  `acceptedToolCallIds` UNCONDITIONALLY first — this is what lets a run
   *  registered AFTER acceptance (the up-front-then-hand-off race) still
   *  come up `admin: true` (see `register()`'s own seed) — then, if a run
   *  already exists for `toolUseId`, flips it live. A no-op past the Set
   *  write if no run exists yet (the common case: the command finished in
   *  the foreground before ever reaching this registry) or it already
   *  exited. */
  markAdmin(toolUseId: string): void {
    this.acceptedToolCallIds.add(toolUseId);
    for (const run of this.runs.values()) {
      if (run.toolUseId !== toolUseId || run.status !== 'running' || run.admin) continue;
      run.admin = true;
      this.emitChangeNow(run);
    }
  }

  /** Code review F2: `onExit()` clears `acceptedToolCallIds` for a run that
   *  actually registered here (background/hand-off) — but the COMMON case
   *  (an ordinary approved sudo that runs and exits in the foreground) never
   *  registers a `ShellRun` at all, per `markAdmin`'s own comment, so its
   *  entry was never removed: one leaked `Set` entry per approved admin
   *  command for the life of the session's `ShellRegistry`. tools/bash.ts
   *  calls this directly on its OWN foreground exit paths (the same
   *  `onCallExit` closure that already unregisters `RunningCalls` and wipes
   *  an unconsumed up-front hold), so the accepted mark for a call that
   *  never reached this registry is still cleared when that call ends. */
  clearAccepted(toolUseId: string): void {
    this.acceptedToolCallIds.delete(toolUseId);
  }

  /** New output since the last read (first read: everything so far). The log's
   *  byte length at the last read IS the cursor (review §5.2).
   *
   *  Reads POSITIONALLY and bounded: never load the whole log. A long build's
   *  log runs to hundreds of MB, and eight polls a turn would each have loaded
   *  all of it just to slice off the tail (2026-08-28 review). When more than
   *  READ_MAX_BYTES is new, the LAST READ_MAX_BYTES are returned, `truncated`
   *  says so, and the cursor still advances to the end of the file — so the
   *  next read is genuinely "since your last look" rather than a replay. */
  async read(shellId: string): Promise<{ run: ShellRun; text: string; truncated: boolean } | undefined> {
    const run = this.runs.get(shellId);
    if (!run) return undefined;
    // WHY serialized per run (2026-09-24 blocking-calls B8): the log read below
    // is now async, so two BashOutput calls for the same shell in one parallel
    // tool batch could both read from the same cursor and hand the model the
    // same output twice. Each read waits for the previous one on this run, so
    // the cursor advances exactly as it did when the read was synchronous.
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
      // WHY fs.promises (2026-09-24 blocking-calls B8): BashOutput runs up to
      // eight times a turn (a stuck command was once polled ~150 times); each
      // sync open/stat/read/close held every window while it ran.
      fh = await fs.promises.open(run.logPath, 'r');
      size = (await fh.stat()).size;
      const pending = Math.max(0, size - run.lastReadBytes);
      const want = Math.min(pending, READ_MAX_BYTES);
      truncated = pending > want;
      if (want > 0) {
        const buf = Buffer.alloc(want);
        const { bytesRead } = await fh.read(buf, 0, want, size - want);
        text = buf.toString('utf8', 0, bytesRead);
        // A bounded read can start mid-line; drop the first partial line rather
        // than hand the model half a word it cannot place.
        if (truncated) text = text.slice(text.indexOf('\n') + 1);
      }
    } catch {
      // The log is best-effort (a write error, a swept file). Fall back to the
      // in-memory ring so a read still answers with the truth we do hold.
      text = run.lastReadBytes === 0 ? this.tailText(run, RING_LINES) : '';
    } finally {
      if (fh !== undefined) { try { await fh.close(); } catch { /* already closed */ } }
    }
    run.lastReadBytes = size;
    // WHY: once the log file is full it stops growing, so the file read above
    // sees nothing new. Serve what the process printed since from the ring
    // (most recent RING_LINES) so a long-running command does not look silent.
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

  /** Kill the family and wait up to KILL_WAIT_MS for the exit. The reason is
   *  recorded BEFORE the signal so the exit handler labels it 'stopped'. */
  async kill(shellId: string, reason: ShellStopReason, opts: { graceMs?: number } = {}): Promise<KillResult> {
    const run = this.runs.get(shellId);
    if (!run) return this.killRestored(shellId, reason, opts);
    if (run.status !== 'running') return { ok: false, run };
    run.stopReason = reason;
    killTree(run.child, opts);
    await Promise.race([run.exited, new Promise<void>((res) => { setTimeout(res, KILL_WAIT_MS).unref(); })]);
    return { ok: true, run };
  }

  /** Stop a re-attached command: signal its (verified) process group, then wait
   *  for the group to vanish. Only ever reached for a record judgeOrphan proved ours. */
  private async killRestored(shellId: string, reason: ShellStopReason, opts: { graceMs?: number }): Promise<KillResult> {
    const entry = this.restored.get(shellId);
    if (!entry || entry.rec.status !== 'running' || !entry.rec.pid) return { ok: false };
    const pid = entry.rec.pid;
    // WHY re-check the start stamp (card #220): restore proved this was our process, but time has
    // passed. If the number now belongs to a different process, signalling it could kill something
    // unrelated, so refuse and record the original as ended. (No stamp or no /proc: unchanged.)
    if (entry.rec.procStart && process.platform === 'linux') {
      const now = await processStartStamp(pid);
      if (now !== undefined && now !== entry.rec.procStart) { this.finishRestored(entry); return { ok: false }; }
    }
    entry.stopReason = reason;
    // killTree needs only a pid and the ability to signal; the real ChildProcess died with the old app.
    // exitCode reads the group's real state (review F4): killTree escalates to SIGKILL only while
    // exitCode is null, and a constant null would signal -pid 2s later even after the group had
    // ended — by then the number may belong to an unrelated process group.
    const stub = {
      pid, signalCode: null, kill: (sig?: NodeJS.Signals) => process.kill(pid, sig),
      get exitCode() { return groupAlive(pid) ? null : 0; },
    } as unknown as ChildProcess;
    killTree(stub, opts);
    const deadline = Date.now() + KILL_WAIT_MS;
    while (groupAlive(pid) && Date.now() < deadline) await new Promise<void>((res) => setTimeout(res, 50));
    if (!groupAlive(pid)) this.finishRestored(entry);
    return { ok: true };
  }

  async killAll(reason: ShellStopReason, opts: { graceMs?: number } = {}): Promise<void> {
    const orphans = [...this.restored.values()].filter((r) => r.rec.status === 'running').map((r) => this.killRestored(r.rec.shellId, reason, opts));
    await Promise.all([...this.list().filter((r) => r.status === 'running').map((r) => this.kill(r.shellId, reason, opts)), ...orphans]);
  }
}
