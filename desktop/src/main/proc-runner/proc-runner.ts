// The app's side of "start programs somewhere else" (card #377; why: exec-core.ts). Every git and gh call the sync code makes goes through here.
//
// What a caller gets: runProcess (a program's whole result, with limits), and execFileViaRunner (the same call shape and error shape as
// util.promisify(child_process.execFile), for code that was already written against that). Neither knows whether a helper exists.
//
// How it behaves:
//   - The helper is started on the first call and then kept (starting it costs ~60 ms; a sync tick makes hundreds of calls).
//   - If it cannot be started, or keeps dying, the call runs in THIS process exactly as before this file existed, and the helper is not tried again for a minute.
//   - If it dies while a call is running, that call ends as a failed one (`lost`): it is NEVER run again by itself, because a git commit run twice is not harmless.
//     The next call starts a fresh helper.
//   - When there is no compiled helper next to this file (tests run the TypeScript source), calls run in this process: tests that fake child_process keep working.
import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import path from 'path';
import { startRun, type RunOutcome, type RunSpec } from './exec-core';

export type { RunOutcome, RunSpec } from './exec-core';

const READY_MS = 5_000;
const RETRY_AFTER_FAILURE_MS = 60_000;
const DEATHS_BEFORE_GIVING_UP = 3;
const DEATH_WINDOW_MS = 60_000;

let scriptOverride: string | null = null;
/** Tests and the stall measurement: run this compiled helper instead of the one next to this file. */
export function useHelperScriptForTests(script: string | null): void { scriptOverride = script; stopHelperNow(); noHelperUntil = 0; deaths.length = 0; scriptLookup = null; }

/** Tests: the helper's process id, to end it the way a crash would. */
export function helperPidForTests(): number | undefined { return helper?.child.pid; }

// WHY looked up once, and asynchronously: this runs inside the main process, where a blocking file check stands the window still (tests/main-blocking-calls.test.ts)
let scriptLookup: Promise<string | null> | null = null;
function helperScript(): Promise<string | null> {
  if (scriptOverride) return Promise.resolve(scriptOverride);
  scriptLookup ??= (async (): Promise<string | null> => {
    const p = path.join(__dirname, 'helper-entry.js');
    // WHY the unpacked copy first (see electron-builder.yml asarUnpack): in the installed app this file sits inside app.asar; the helper is run as plain Node from a real file beside it
    const real = p.replace(/app\.asar(?!\.unpacked)/, 'app.asar.unpacked');
    const there = async (f: string): Promise<boolean> => fs.promises.access(f).then(() => true, () => false);
    if (real !== p && await there(real)) return real;
    return (await there(p)) ? p : null;
  })();
  return scriptLookup;
}

interface Pending { resolve(o: RunOutcome): void }
interface Helper { child: ChildProcess; pending: Map<number, Pending>; ready: Promise<boolean> }
let helper: Helper | null = null;
let starting: Promise<Helper | null> | null = null;
/** The helper process that `starting` is about, so an old helper's late exit never clears a NEWER start. */
let startingFor: ChildProcess | null = null;
let noHelperUntil = 0;
const deaths: number[] = [];
let nextId = 1;

/** Only for tests that switch which helper script runs, and the start-up path below (a helper that never said ready has no program running). Not used when the app exits: an exiting app lets the helper finish what it is running (helper-entry.ts). */
function stopHelperNow(): void {
  const h = helper; helper = null; starting = null;
  if (h) { try { h.child.kill('SIGKILL'); } catch { /* benign: already gone */ } }
}

function giveUpFor(ms: number): void { noHelperUntil = Date.now() + ms; }

async function ensureHelper(): Promise<Helper | null> {
  if (helper) return helper;
  if (Date.now() < noHelperUntil) return null;
  if (starting) return starting;
  const script = await helperScript();
  if (!script) return null;
  if (helper) return helper;
  if (starting) return starting;   // another call began starting it while this one looked for the file
  starting = (async (): Promise<Helper | null> => {
    let child: ChildProcess;
    try {
      // WHY the app's own executable as plain Node: on a packaged app there is no separate `node`; with ELECTRON_RUN_AS_NODE the same file runs a script
      // without opening any window, and under the headless super-host (plain Node already) the variable changes nothing.
      // WHY a short environment: the helper starts programs with the environment each call carries, so it needs none of the app's own.
      child = spawn(process.execPath, [script], {
        env: { ELECTRON_RUN_AS_NODE: '1', PATH: process.env.PATH, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, SystemRoot: process.env.SystemRoot, TMPDIR: process.env.TMPDIR, TEMP: process.env.TEMP, TMP: process.env.TMP },
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'], serialization: 'advanced', windowsHide: true,
      });
    } catch { giveUpFor(RETRY_AFTER_FAILURE_MS); starting = null; return null; }
    const pending = new Map<number, Pending>();
    let markReady: (ok: boolean) => void = () => undefined;
    const ready = new Promise<boolean>((r) => { markReady = r; });
    startingFor = child;
    const h: Helper = { child, pending, ready };
    child.on('message', (m: { t: string; id?: number; outcome?: RunOutcome }) => {
      if (m.t === 'ready') { markReady(true); return; }
      if (m.t === 'done' && m.id !== undefined && m.outcome) {
        const p = pending.get(m.id); if (!p) return;
        pending.delete(m.id);
        const o = m.outcome;
        // The channel hands buffers back as plain byte arrays; callers get real Buffers.
        p.resolve({ ...o, stdout: Buffer.from(o.stdout.buffer, o.stdout.byteOffset, o.stdout.byteLength), stderr: Buffer.from(o.stderr.buffer, o.stderr.byteOffset, o.stderr.byteLength) });
      }
    });
    let diedOnce = false;
    const died = (): void => {
      // WHY once per helper: a dying process reports both 'error' and 'exit' (or either twice); counting each would give up on a healthy replacement
      if (diedOnce) return; diedOnce = true;
      markReady(false);
      if (helper === h) helper = null;
      // WHY only this helper's own start: a late event from an old helper must not wipe the start of a newer one
      if (startingFor === child) { starting = null; startingFor = null; }
      const now = Date.now(); deaths.push(now);
      while (deaths.length && now - deaths[0] > DEATH_WINDOW_MS) deaths.shift();
      if (deaths.length >= DEATHS_BEFORE_GIVING_UP) giveUpFor(RETRY_AFTER_FAILURE_MS);
      // WHY `lost` and no retry: see the header
      for (const p of pending.values()) p.resolve({ code: null, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), killed: null, lost: true });
      pending.clear();
    };
    child.on('exit', died);
    child.on('error', died);
    // WHY unref: the helper must never be the thing that keeps the app open. It ends by itself when the channel closes (helper-entry.ts).
    child.unref(); (child as ChildProcess & { channel?: { unref?: () => void } }).channel?.unref?.();
    const timer = setTimeout(() => markReady(false), READY_MS);
    const ok = await ready; clearTimeout(timer);
    if (startingFor === child) { starting = null; startingFor = null; }
    if (!ok) { giveUpFor(RETRY_AFTER_FAILURE_MS); try { child.kill('SIGKILL'); } catch { /* benign: already gone */ } return null; }
    helper = h;
    return h;
  })();
  return starting;
}

let inFlight = 0;
/** Tests with a virtual clock: how many calls are running now. WHY: a program run for us (here or in the helper) is invisible to the event loop's list of busy things, so a test would move its clock on over it. */
export function runsInFlightForTests(): number { return inFlight; }

/** Run a program and get its whole result. Never throws for a program that fails: the outcome says (code, signal, killed, spawnError, lost). */
export async function runProcess(spec: RunSpec, signal?: AbortSignal): Promise<RunOutcome> {
  inFlight++;
  try { return await runProcessNow(spec, signal); } finally { inFlight--; }
}

async function runProcessNow(spec: RunSpec, signal?: AbortSignal): Promise<RunOutcome> {
  // WHY the environment and folder are filled in here: a call that leaves them out means "this app's own", and the helper's own are not that.
  const full: RunSpec = { ...spec, env: spec.env ?? (process.env as Record<string, string | undefined>), cwd: spec.cwd ?? process.cwd() };
  // WHY answered without starting anything: a call whose owner already gave up must not run at all (the in-process path used to start the program and stop it at once; the result is the same, minus the start)
  if (signal?.aborted) return { code: null, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), killed: 'abort' };
  const h = await ensureHelper();
  // WHY checked again: the helper can take a while to start (the first call of the run), and the owner may have given up in that time
  if (signal?.aborted) return { code: null, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), killed: 'abort' };
  if (!h) return runHere(full, signal);
  const id = nextId++;
  let onAbort: (() => void) | null = null;
  try {
    return await new Promise<RunOutcome>((resolve) => {
      h.pending.set(id, { resolve });
      // WHY the order: the run is sent first and the stop listener is added after it, so a stop can never reach the helper before the thing it stops (the helper ignores a stop for a call it has not heard of)
      try { h.child.send({ t: 'run', id, spec: full }); }
      catch { h.pending.delete(id); resolve({ code: null, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), killed: null, lost: true }); return; }
      onAbort = (): void => { try { h.child.send({ t: 'cancel', id }); } catch { /* benign: the helper is gone; its pending calls were already ended */ } };
      if (signal) { if (signal.aborted) onAbort(); else signal.addEventListener('abort', onAbort, { once: true }); }
    });
  } finally { if (signal && onAbort) signal.removeEventListener('abort', onAbort); }
}

function runHere(spec: RunSpec, signal?: AbortSignal): Promise<RunOutcome> {
  const r = startRun(spec);
  if (signal) { if (signal.aborted) r.cancel(); else signal.addEventListener('abort', () => r.cancel(), { once: true }); }
  return r.done;
}

/** What util.promisify(child_process.execFile) throws, as far as the app's callers read it: `code` (the exit code, or a name such as ENOENT), `killed`, `signal`, `stdout`, `stderr`, `message`. */
class ExecFileError extends Error {
  code: number | string | null = null; killed = false; signal: string | null = null; stdout: string | Buffer = ''; stderr: string | Buffer = ''; cmd = '';
}

type ExecOpts = { cwd?: string; env?: NodeJS.ProcessEnv; timeout?: number; maxBuffer?: number; signal?: AbortSignal };

async function execOutcome(file: string, args: string[], o: ExecOpts): Promise<{ r: RunOutcome; fail: (message: string, code: number | string | null, out: string | Buffer, err: string | Buffer) => never; cmd: string; maxBuffer: number }> {
  const maxBuffer = o.maxBuffer ?? 1024 * 1024;   // Node's own default
  const r = await runProcess({ file, args, cwd: o.cwd, env: o.env as Record<string, string | undefined> | undefined, stdin: 'pipe', timeoutMs: o.timeout || undefined, killSignal: 'SIGTERM', maxStdout: maxBuffer, maxStderr: maxBuffer, stderrOverflow: 'kill', destroyPipes: true }, o.signal);   // as execFile: a program the child left behind must not hold the call open
  const cmd = [file, ...args].join(' ');
  const fail = (message: string, code: number | string | null, out: string | Buffer, err: string | Buffer): never => {
    const e = new ExecFileError(message); e.code = code; e.killed = r.killed !== null; e.signal = r.signal; e.stdout = out; e.stderr = err; e.cmd = cmd; throw e;
  };
  return { r, fail, cmd, maxBuffer };
}

function judge(x: Awaited<ReturnType<typeof execOutcome>>, out: string | Buffer, err: string | Buffer): void {
  const { r, fail, cmd } = x;
  if (r.spawnError) fail(r.spawnError.message, r.spawnError.code ?? null, out, err);
  if (r.lost) fail(`Command failed: ${cmd}\nthe helper that was running it stopped`, null, out, err);
  if (r.killed === 'size') fail(`${r.overflow ?? 'stdout'} maxBuffer length exceeded`, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', out, err);
  if (r.killed || r.code !== 0) fail(`Command failed: ${cmd}\n${err.toString()}`, r.killed ? null : r.code, out, err);
}

/** Drop-in for `promisify(execFile)(file, args, { cwd, env, timeout, maxBuffer, encoding: 'utf8' })` that runs the program through the helper. */
export async function execFileViaRunner(file: string, args: string[], o: ExecOpts = {}): Promise<{ stdout: string; stderr: string }> {
  const x = await execOutcome(file, args, o);
  const out = x.r.stdout.toString('utf8'); const err = x.r.stderr.toString('utf8');
  judge(x, out, err);
  return { stdout: out, stderr: err };
}

/** The same with `encoding: 'buffer'`: the output comes back as bytes (a file's content must not pass through text). */
export async function execFileBufferViaRunner(file: string, args: string[], o: ExecOpts = {}): Promise<{ stdout: Buffer; stderr: Buffer }> {
  const x = await execOutcome(file, args, o);
  judge(x, x.r.stdout, x.r.stderr);
  return { stdout: x.r.stdout, stderr: x.r.stderr };
}
