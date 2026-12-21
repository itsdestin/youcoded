// Start one program, collect what it says, stop it on a limit. The ONE copy of this logic: the helper process runs it, and the app falls back to
// running it in-process when the helper cannot be used (see proc-runner.ts).
//
// WHY this exists at all (card #377): starting a program (fork/exec) is done by the process that asks, on its one thread. In the app's main process
// that thread is also the window's drawing and typing thread, so every git call a sync tick makes (about 200 starts of ~1.4 ms each, measured by
// tests/spawn-stall-measure.test.ts) is time the window stands still. A small helper process starts the programs instead; the main process only sends a
// short message and gets a short answer. This file knows nothing about git: callers keep building their own arguments, environment and error shapes.
//
// Only Node's own modules are imported here: it is also loaded by the helper, which must start fast and never load the app.
import { spawn, type ChildProcess } from 'child_process';

type KillCause = 'timeout' | 'idle' | 'size' | 'abort';

export interface RunSpec {
  file: string;
  args: string[];
  cwd?: string;
  /** The child's whole environment, exactly as given (nothing is added from the process that runs this). Undefined values are dropped, as Node does. */
  env?: Record<string, string | undefined>;
  /** 'pipe' (default): stdin is a pipe that is fed `input` and then closed. 'ignore': no stdin at all. */
  stdin?: 'pipe' | 'ignore';
  input?: Uint8Array | string;
  /** Stop the program this long after it started. */
  timeoutMs?: number;
  /** Stop the program when it has said nothing for this long (any output re-arms it). */
  idleMs?: number;
  /** Signal used for every stop above and for `cancel` (default SIGTERM). */
  killSignal?: 'SIGTERM' | 'SIGKILL';
  /** Also close the output pipes when stopping: a program the child started and that outlived it can hold them open, and the call must still end. */
  destroyPipes?: boolean;
  /** Stop the program when its output passes this many bytes; the answer then says `killed: 'size'`. */
  maxStdout?: number;
  /** What to do with error output past `maxStderr`: stop the program ('kill') or silently drop the rest ('drop', the default). */
  maxStderr?: number;
  stderrOverflow?: 'kill' | 'drop';
  /** Keep only the LAST this-many bytes of each stream (never stops the program for size). For callers that read the end of a long, progress-style output. */
  tailBytes?: number;
}

export interface RunOutcome {
  /** Exit code; null when the program was ended by a signal or never started. */
  code: number | null;
  signal: string | null;
  stdout: Buffer;
  stderr: Buffer;
  /** Why WE stopped it, if we did. */
  killed: KillCause | null;
  /** The program could not be started (git missing, a bad folder): Node's error name and text. */
  spawnError?: { code?: string; errno?: number; message: string };
  /** With `killed: 'size'`: which stream went over its limit. */
  overflow?: 'stdout' | 'stderr';
  /** Only set by the client: the helper process died while this call was running. The program's own result is unknown. */
  lost?: boolean;
}

export interface Running { done: Promise<RunOutcome>; cancel(): void }

const toBuffer = (b: Uint8Array | string): Buffer => (typeof b === 'string' ? Buffer.from(b) : Buffer.isBuffer(b) ? b : Buffer.from(b.buffer, b.byteOffset, b.byteLength));

/** One stream's bytes. With `tailBytes` only the end is kept (compacted now and then so a long progress-style output never grows without bound). */
class Collector {
  private chunks: Buffer[] = []; size = 0;
  constructor(private readonly tailBytes?: number) {}
  push(d: Buffer): void {
    this.chunks.push(d); this.size += d.length;
    if (this.tailBytes && this.size > this.tailBytes * 2) { const keep = Buffer.concat(this.chunks).subarray(-this.tailBytes); this.chunks = [keep]; this.size = keep.length; }
  }
  value(): Buffer { const all = Buffer.concat(this.chunks); return this.tailBytes && all.length > this.tailBytes ? all.subarray(all.length - this.tailBytes) : all; }
}

export function startRun(spec: RunSpec): Running {
  let child: ChildProcess | null = null;
  let killedBy: KillCause | null = null;
  const stopWith = (cause: KillCause): void => {
    if (!child || killedBy) return;
    killedBy = cause;
    child.kill(spec.killSignal ?? 'SIGTERM');
    // WHY the pipes are closed too (when asked): see `destroyPipes`
    if (spec.destroyPipes) { child.stdout?.destroy(); child.stderr?.destroy(); }
  };

  const done = new Promise<RunOutcome>((resolve) => {
    const out = new Collector(spec.tailBytes); const err = new Collector(spec.tailBytes);
    let settled = false; let overflowed: 'stdout' | 'stderr' | undefined;
    let timer: NodeJS.Timeout | undefined; let idle: NodeJS.Timeout | undefined;
    const outcome = (extra: Partial<RunOutcome>): RunOutcome => ({ code: null, signal: null, stdout: out.value(), stderr: err.value(), killed: killedBy, ...(overflowed ? { overflow: overflowed } : {}), ...extra });
    const settle = (o: RunOutcome): void => { if (settled) return; settled = true; clearTimeout(timer); clearTimeout(idle); resolve(o); };
    const armIdle = (): void => { if (!spec.idleMs) return; clearTimeout(idle); idle = setTimeout(() => stopWith('idle'), spec.idleMs); };
    try {
      // The program is started inside this constructor, so `child` is set before startRun returns and `cancel` always has something to stop.
      child = spawn(spec.file, spec.args, { cwd: spec.cwd, env: spec.env as NodeJS.ProcessEnv | undefined, stdio: [spec.stdin === 'ignore' ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    } catch (e) { const x = e as NodeJS.ErrnoException; settle(outcome({ spawnError: { code: x.code, errno: x.errno, message: x.message } })); return; }
    const c = child;
    if (spec.timeoutMs) timer = setTimeout(() => stopWith('timeout'), spec.timeoutMs);
    armIdle();
    c.stdout?.on('data', (d: Buffer) => {
      if (killedBy) return;   // already being stopped: what arrives now is not part of the answer
      armIdle();
      if (!spec.tailBytes && spec.maxStdout !== undefined && out.size + d.length > spec.maxStdout) {
        // WHY cut at the limit (as execFile does): the chunk that crosses it is kept only up to the limit, so a caller sees at most `maxStdout` bytes
        out.push(d.subarray(0, spec.maxStdout - out.size)); overflowed = 'stdout'; stopWith('size'); return;
      }
      out.push(d);
    });
    c.stderr?.on('data', (d: Buffer) => {
      armIdle();
      if (!spec.tailBytes && spec.maxStderr !== undefined && err.size + d.length > spec.maxStderr) {
        if (spec.stderrOverflow === 'kill') { if (!killedBy) { err.push(d.subarray(0, spec.maxStderr - err.size)); overflowed = 'stderr'; stopWith('size'); } }
        else if (err.size < spec.maxStderr) err.push(d);   // 'drop': the first chunk past the limit is kept whole (as the carrier always did), the rest dropped
        return;
      }
      err.push(d);
    });
    c.on('error', (e: NodeJS.ErrnoException) => settle(outcome({ spawnError: { code: e.code, errno: e.errno, message: e.message } })));
    // WHY a no-op handler: git may exit before it reads its input; its exit code says why
    c.stdin?.on('error', () => { /* benign: see above */ });
    c.on('close', (code, signal) => settle(outcome({ code, signal })));
    if (c.stdin) { if (spec.input !== undefined) c.stdin.end(toBuffer(spec.input)); else c.stdin.end(); }
  });
  return { done, cancel: () => stopWith('abort') };
}
