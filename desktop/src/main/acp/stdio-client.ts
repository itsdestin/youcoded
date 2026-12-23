// ACP stdio client: newline-delimited JSON-RPC 2.0 to one agent process. Shared by Antigravity (agy/acp-client.ts) and
// the outside agents a chat can hand work to (linked-run.ts). No event is named 'error', so none can throw out of the emitter.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';
import { EventEmitter } from 'node:events';
import { shouldUseShell } from '../prerequisite-installer';
import { killTree } from '../agy/kill-tree';
import { isRecord } from '../store-file';
import { AcpRpcError, type JsonRpcId, type JsonRpcMessage } from './rpc';

export type AcpProcessFailure = 'not-running' | 'exited' | 'spawn-failed' | 'folder-missing' | 'timed-out';

/** Told the child's process group at spawn and when it ends, as a crash backstop. */
export interface AcpGroupRecorder {
  record(pgid: number): Promise<void>;
  remove(pgid: number): Promise<void>;
}

export interface AcpStdioOptions {
  /** How the program is named in error messages. */
  name: string;
  /** Full path to the program. */
  program: string;
  /** Fixed words or the person's own command; never model text. */
  args: string[];
  cwd: string;
  /** The child's WHOLE environment. */
  env: NodeJS.ProcessEnv;
  /** Bytes of stderr kept (newest). Default 16 KiB. */
  stderrLimit?: number;
  /** Longest single protocol line accepted. A longer one is dropped with a protocol-error. Default 32 MiB. */
  maxLineBytes?: number;
  /** After close() ends stdin, how long the program may take to exit before it is killed. Default 2000 ms. */
  closeGraceMs?: number;
  /** Startup calls only; a prompt never times out. */
  handshakeTimeoutMs?: number;
  groups?: AcpGroupRecorder;
  /** Lets a caller throw its own error class (and words for a missing folder). */
  makeError?: (message: string, kind: AcpProcessFailure, stderr: string, exit: number | string | null) => Error;
  folderMissingMessage?: (cwd: string) => string;
}

export interface AcpNotification { method: string; params: unknown }
export interface AcpAgentRequest { id: JsonRpcId; method: string; params: unknown }
export interface AcpExit { code: number | null; signal: NodeJS.Signals | null; stderr: string }

/** Answers an agent->client request with the JSON-RPC `result`; throw `AcpRpcError` for an error answer. With no handler, asks
 *  and questions are cancelled and the rest get -32601, so the agent is never left waiting. */
export type AcpRequestHandler = (request: AcpAgentRequest) => unknown | Promise<unknown>;

export class AcpProcessError extends Error {
  constructor(message: string, readonly kind: AcpProcessFailure, readonly stderrTail = '', readonly exit: number | string | null = null) {
    super(message);
    this.name = 'AcpProcessError';
  }
}

const METHOD_NOT_FOUND = -32601;
const INTERNAL_ERROR = -32603;
/** After close() killed the program, the longest it still waits for the exit before it resolves anyway. */
const CLOSE_HARD_CAP_MS = 3000;
/** After the process exits, how long to wait for its remaining stdout before reporting the exit. */
const EXIT_DRAIN_MS = 250;

/** One process, one conversation. A subclass adds the protocol calls it needs. */
export class AcpStdioClient extends EventEmitter {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly decoder = new StringDecoder('utf8');
  private readonly errDecoder = new StringDecoder('utf8');
  private input = '';
  private skippingOversizedLine = false;
  private nextId = 1;
  private readonly pending = new Map<JsonRpcId, { resolve: (value: unknown) => void; reject: (error: Error) => void; rearm?: () => void }>();
  private stderr = '';
  private readonly stderrLimit: number;
  private readonly maxLineBytes: number;
  private readonly closeGraceMs: number;
  protected readonly handshakeTimeoutMs: number;
  private readonly groups: AcpGroupRecorder | undefined;
  private requestHandler: AcpRequestHandler | null = null;
  private closed = false;
  private exited = false;
  private readonly exitWaiters: Array<() => void> = [];

  private readonly name: string;
  private readonly makeError: NonNullable<AcpStdioOptions['makeError']>;
  private readonly folderMissingMessage: (cwd: string) => string;

  constructor(options: AcpStdioOptions) {
    super();
    this.name = options.name;
    this.makeError = options.makeError ?? ((message, kind, stderr, exit) => new AcpProcessError(message, kind, stderr, exit));
    this.folderMissingMessage = options.folderMissingMessage ?? ((cwd) => `The folder ${cwd} no longer exists.`);
    this.stderrLimit = options.stderrLimit ?? 16_384;
    this.maxLineBytes = options.maxLineBytes ?? 32 * 1024 * 1024;
    this.closeGraceMs = options.closeGraceMs ?? 2000;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 60_000;
    this.groups = options.groups;
    // Node refuses .cmd/.bat without a shell (spawn EINVAL); quoted because a shell splits a path at its spaces.
    const shell = shouldUseShell(options.program, process.platform);
    // The shell is handed one joined line, so an argument with a space keeps its quotes too.
    const args = shell ? options.args.map((a) => (/\s/.test(a) ? `"${a}"` : a)) : options.args;
    this.child = spawn(shell ? `"${options.program}"` : options.program, args, {
      cwd: options.cwd, env: options.env, stdio: ['pipe', 'pipe', 'pipe'], shell,
      // Own process group on POSIX: the agent's tool children outlive it, and kill(-pid) reaches them without hitting ours. Windows: taskkill /T.
      detached: process.platform !== 'win32', windowsHide: true,
    });
    // If YouCoded crashes, the next launch sweeps recorded groups (agy/orphan-groups.ts, linked-orphans.ts).
    if (this.child.pid && process.platform !== 'win32') void this.groups?.record(this.child.pid);
    this.child.stdout.on('data', (chunk: Buffer) => {
      // Any output restarts the startup limit: replaying a long chat takes longer than the limit.
      for (const waiting of this.pending.values()) waiting.rearm?.();
      this.consume(this.decoder.write(chunk));
    });
    this.child.stderr.on('data', (chunk: Buffer) => {
      this.stderr = (this.stderr + this.errDecoder.write(chunk)).slice(-this.stderrLimit);
    });
    // Writing to a dead process raises EPIPE, which unhandled would crash main.
    this.child.stdin.on('error', () => { /* benign: the exit handler reports the death and fails pending requests */ });
    // Spawn failure: no 'exit' follows.
    this.child.once('error', (error) => { void this.spawnFailed(options.cwd, error); });
    // 'exit' can fire before the last stdout bytes; the wait is capped because a grandchild may hold the pipe open.
    this.child.once('exit', (code, signal) => {
      const done = () => this.finish(code, signal, this.makeError(`${this.name} closed unexpectedly (exit code ${code ?? signal ?? 'unknown'})`, 'exited', this.stderr, code ?? signal ?? null));
      if (this.child.stdout.destroyed || this.child.stdout.readableEnded) { done(); return; }
      const timer = setTimeout(done, EXIT_DRAIN_MS);
      (timer as { unref?: () => void }).unref?.();
      this.child.stdout.once('close', () => { clearTimeout(timer); done(); });
    });
  }

  /** A missing folder reports the same ENOENT as a missing program, so the folder is checked. */
  private async spawnFailed(cwd: string, error: Error): Promise<void> {
    const gone = await stat(cwd).then(() => false, (e: NodeJS.ErrnoException) => e.code === 'ENOENT' || e.code === 'ENOTDIR');
    this.finish(null, null, gone ? this.makeError(this.folderMissingMessage(cwd), 'folder-missing', '', null) : this.makeError(`${this.name} could not be started: ${error.message}`, 'spawn-failed', this.stderr, null));
  }

  get stderrTail(): string { return this.stderr; }
  get running(): boolean { return !this.closed && !this.exited; }

  setRequestHandler(handler: AcpRequestHandler | null): void { this.requestHandler = handler; }

  /** `timeoutMs` is for startup calls only (a silent agent leaves the caller "starting" forever); a turn can run as long as the work does. */
  request<T = unknown>(method: string, params: unknown = {}, timeoutMs?: number): Promise<T> {
    if (!this.running || !this.child.stdin.writable) return Promise.reject(this.makeError(`${this.name} is not running`, 'not-running', this.stderr, null));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const arm = (): void => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          if (!this.pending.delete(id)) return;
          // Say only what was observed; the cause is unknown.
          reject(this.makeError(`${this.name} did not answer within ${Math.round((timeoutMs ?? 0) / 1000)} seconds`, 'timed-out', this.stderr, null));
        }, timeoutMs);
        (timer as { unref?: () => void }).unref?.();
      };
      if (timeoutMs !== undefined) arm();
      this.pending.set(id, {
        resolve: (value) => { if (timer) clearTimeout(timer); resolve(value as T); },
        reject: (error) => { if (timer) clearTimeout(timer); reject(error); },
        ...(timeoutMs !== undefined ? { rearm: arm } : {}),
      });
      this.write({ jsonrpc: '2.0', id, method, params }, (error) => {
        if (error && this.child.pid === undefined) return; // it never started: spawnFailed answers
        if (error && this.pending.delete(id)) { if (timer) clearTimeout(timer); reject(error); }
      });
    });
  }

  /** Returns false, never throws, when the process is gone. */
  notify(method: string, params: unknown = {}): boolean {
    if (!this.running || !this.child.stdin.writable) return false;
    this.write({ jsonrpc: '2.0', method, params });
    return true;
  }

  /** Ends stdin (an agent exits when the pipe closes), kills only after `closeGraceMs`. There is no ACP 'shutdown' method. */
  async close(): Promise<void> {
    if (this.exited) return;
    this.closed = true;
    const gone = new Promise<void>((resolve) => this.exitWaiters.push(resolve));
    try { this.child.stdin.end(); } catch { /* benign: already closed */ }
    // A wedged agent ignores its closed pipe: kill the whole tree. Hard cap because quit awaits every close.
    let hardCap: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      this.killTree();
      hardCap = setTimeout(() => this.finish(null, null, this.makeError(`${this.name} did not exit after it was killed`, 'exited', this.stderr, null)), CLOSE_HARD_CAP_MS);
      (hardCap as { unref?: () => void }).unref?.();
    }, this.closeGraceMs);
    (timer as { unref?: () => void }).unref?.();
    await gone;
    clearTimeout(timer);
    if (hardCap) clearTimeout(hardCap);
  }

  /** The child is its own group leader, so -pid never hits our group. */
  private killTree(): void { killTree(this.child); }

  private write(message: JsonRpcMessage, done?: (error?: Error | null) => void): void {
    this.child.stdin.write(`${JSON.stringify(message)}\n`, done);
  }

  /** The limit is in bytes; counted exactly only when the length cannot decide. */
  private overLimit(text: string): boolean {
    if (text.length > this.maxLineBytes) return true; // every unit is at least one byte
    if (text.length * 3 <= this.maxLineBytes) return false; // no unit is more than three
    return Buffer.byteLength(text, 'utf8') > this.maxLineBytes;
  }

  private consume(text: string): void {
    this.input += text;
    for (;;) {
      const newline = this.input.indexOf('\n');
      if (newline < 0) {
        // An endless line is dropped, and its tail skipped, to bound memory.
        if (this.overLimit(this.input)) {
          this.input = '';
          if (!this.skippingOversizedLine) this.emit('protocol-error', new Error('ACP line exceeded the size limit'));
          this.skippingOversizedLine = true;
        }
        return;
      }
      const raw = this.input.slice(0, newline);
      this.input = this.input.slice(newline + 1);
      if (this.skippingOversizedLine) { this.skippingOversizedLine = false; continue; }
      // A complete over-long line arriving in one piece.
      if (this.overLimit(raw)) { this.emit('protocol-error', new Error('ACP line exceeded the size limit')); continue; }
      const line = raw.trim();
      if (line) this.dispatch(line);
    }
  }

  private dispatch(line: string): void {
    let message: unknown;
    try { message = JSON.parse(line); } catch { this.emit('protocol-error', new Error('Invalid JSON-RPC line')); return; }
    if (!isRecord(message)) { this.emit('protocol-error', new Error('JSON-RPC line is not an object')); return; }
    const id = message.id;
    const method = message.method;
    const hasId = typeof id === 'string' || typeof id === 'number';
    if (hasId && method === undefined) { this.settle(id, message as unknown as JsonRpcMessage); return; }
    if (typeof method === 'string' && hasId) { void this.answerAgentRequest({ id, method, params: message.params }); return; }
    if (typeof method === 'string') { this.emit('notification', { method, params: message.params } satisfies AcpNotification); return; }
    // Unknown message kinds are ignored.
  }

  private settle(id: JsonRpcId, message: JsonRpcMessage): void {
    const waiting = this.pending.get(id);
    if (!waiting) return;
    this.pending.delete(id);
    if (message.error) waiting.reject(new AcpRpcError(message.error.code, message.error.message, message.error.data));
    else waiting.resolve(message.result);
  }

  private async answerAgentRequest(request: AcpAgentRequest): Promise<void> {
    const reply = (message: JsonRpcMessage) => { if (this.running && this.child.stdin.writable) this.write(message); };
    try {
      if (!this.requestHandler) {
        // Nobody can decide, so a permission ask is never allowed.
        if (request.method === 'session/request_permission') { reply({ jsonrpc: '2.0', id: request.id, result: { outcome: { outcome: 'cancelled' } } }); return; }
        if (request.method === 'elicitation/create') { reply({ jsonrpc: '2.0', id: request.id, result: { action: 'cancel' } }); return; }
        reply({ jsonrpc: '2.0', id: request.id, error: { code: METHOD_NOT_FOUND, message: `Method not found: ${request.method}` } });
        return;
      }
      const result = await this.requestHandler(request);
      reply({ jsonrpc: '2.0', id: request.id, result: result ?? null });
    } catch (error) {
      if (error instanceof AcpRpcError) reply({ jsonrpc: '2.0', id: request.id, error: { code: error.code, message: error.message } });
      else reply({ jsonrpc: '2.0', id: request.id, error: { code: INTERNAL_ERROR, message: error instanceof Error ? error.message : 'Internal error' } });
    }
  }

  private finish(code: number | null, signal: NodeJS.Signals | null, reason: Error): void {
    if (this.exited) return;
    this.exited = true;
    this.closed = true;
    // The agent's tool children outlive it, even after a clean exit. Probe first: a live group's id cannot be reused as a pid, so a group
    // that still answers is ours; one that does not must not be signalled.
    if (process.platform !== 'win32' && this.child.pid) {
      try { process.kill(-this.child.pid, 0); process.kill(-this.child.pid, 'SIGKILL'); } catch { /* benign: no member left */ }
    }
    // Swept, so nothing is left for the next launch.
    if (this.child.pid && process.platform !== 'win32') void this.groups?.remove(this.child.pid);
    for (const { reject } of this.pending.values()) reject(reason);
    this.pending.clear();
    this.emit('exit', { code, signal, stderr: this.stderr } satisfies AcpExit);
    for (const wake of this.exitWaiters.splice(0)) wake();
  }
}
