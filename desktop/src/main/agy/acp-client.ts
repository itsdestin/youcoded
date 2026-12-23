import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { EventEmitter } from 'node:events';
import { resolveCommand as resolveOnPath } from '../prerequisite-installer';
import { planSpawn } from '../windows-spawn';
import { isInheritedSessionVar } from '../inherited-session-env';
import { agyFolderMissing } from '../../shared/agy-errors';
import { killTree } from './kill-tree';
import type { AgyGroupRecorder } from './orphan-groups';
import {
  AcpRpcError, AgyProcessError, isRecord,
  type AcpContentBlock, type AcpInitializeResult, type AcpMcpServer, type AcpPromptResult,
  type AcpSessionSetup, type JsonRpcId, type JsonRpcMessage,
} from './acp-types';

export { AcpRpcError, AgyProcessError } from './acp-types';

// WHY the whole environment minus a short list: agy runs the person's commands (git over SSH, Android/Java builds need their
// variables), and its sign-in opens the browser with `xdg-open`, which needs the desktop's (without KDE_SESSION_VERSION it
// silently opens nothing on Plasma 6).

// Would make agy use another account than the signed-in subscription. GOOGLE_APPLICATION_CREDENTIALS and GOOGLE_CLOUD_PROJECT
// stay: they belong to the person's own cloud tools.
const OTHER_SIGN_IN = new Set([
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'AGY_ADC_AUTH', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_GENAI_USE_ENTERPRISE', 'GOOGLE_GEMINI_BASE_URL',
  // Would send the chat to another server.
  'CLOUD_CODE_URL',
]);
// The app's private channels and another chat's identity (else agy reports into a stranger's chat). ANTIGRAVITY_* is inherited
// when the app is started from inside an Antigravity chat.
const APP_PRIVATE_PREFIX = ['YOUCODED_', 'CLAUDE_DESKTOP_', 'CLAUDE_CODE_MESSAGING_', 'ANTIGRAVITY_'];

/** The app's env minus the above, plus `extra` (which may set a YOUCODED_ variable on purpose). */
export function buildAgyEnv(parent: NodeJS.ProcessEnv, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  const never = (name: string) => isInheritedSessionVar(name) || OTHER_SIGN_IN.has(name.toUpperCase());
  const inheritedOnly = (name: string) => APP_PRIVATE_PREFIX.some((p) => name.toUpperCase().startsWith(p));
  for (const [name, value] of Object.entries(parent)) if (value !== undefined && !never(name) && !inheritedOnly(name)) out[name] = value;
  for (const [name, value] of Object.entries(extra)) if (value !== undefined && !never(name)) out[name] = value;
  return out;
}

export interface AgyClientOptions {
  /** Path to `agy`. Tests run a fake. */
  binaryPath?: string;
  /** Bare program name to full path. Skipped when `binaryPath` is absolute. */
  resolveCommand?: (command: string) => string;
  /** Arguments after the program. Default `['acp']`. */
  args?: string[];
  cwd: string;
  /** EXTRA variables for the child, added to the app's own environment (see buildAgyEnv). */
  env?: Record<string, string | undefined>;
  /** Env passed on, before buildAgyEnv filters it. */
  parentEnv?: NodeJS.ProcessEnv;
  /** Bytes of stderr kept (newest). Default 16 KiB. */
  stderrLimit?: number;
  /** Longest single protocol line accepted. A longer one is dropped with a protocol-error. Default 32 MiB. */
  maxLineBytes?: number;
  /** After close() ends stdin, how long the program may take to exit before it is killed. Default 2000 ms. */
  closeGraceMs?: number;
  /** Startup calls only; a prompt never times out. */
  handshakeTimeoutMs?: number;
  /** Crash backstop: told the child's process group at spawn and when it ends (see orphan-groups.ts). Absent = none. */
  groups?: AgyGroupRecorder;
}

export interface AgyNotification { method: string; params: unknown }
export interface AgyAgentRequest { id: JsonRpcId; method: string; params: unknown }
export interface AgyExit { code: number | null; signal: NodeJS.Signals | null; stderr: string }

/** Answers an agent->client request with the JSON-RPC `result`; throw `AcpRpcError` for an error answer. With no handler, asks
 *  and questions are cancelled and the rest get -32601, so agy is never left waiting. */
export type AgyRequestHandler = (request: AgyAgentRequest) => unknown | Promise<unknown>;

const METHOD_NOT_FOUND = -32601;
const INTERNAL_ERROR = -32603;
/** After close() killed the program, the longest it still waits for the exit before it resolves anyway. */
const CLOSE_HARD_CAP_MS = 3000;
/** After the process exits, how long to wait for its remaining stdout before reporting the exit. */
const EXIT_DRAIN_MS = 250;

/**
 * ACP stdio client: newline-delimited JSON-RPC 2.0 to ONE `agy acp` process per chat. It only speaks the documented protocol and
 * never touches agy's credentials or files (Terms §6). No event is named 'error', so none can throw out of the emitter.
 */
export class AgyAcpClient extends EventEmitter {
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
  private readonly handshakeTimeoutMs: number;
  private readonly groups: AgyGroupRecorder | undefined;
  private requestHandler: AgyRequestHandler | null = null;
  private closed = false;
  private exited = false;
  private readonly exitWaiters: Array<() => void> = [];

  constructor(options: AgyClientOptions) {
    super();
    this.stderrLimit = options.stderrLimit ?? 16_384;
    this.maxLineBytes = options.maxLineBytes ?? 32 * 1024 * 1024;
    this.closeGraceMs = options.closeGraceMs ?? 2000;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 60_000;
    this.groups = options.groups;
    // A bare 'agy' fails on Windows when it is a .cmd shim.
    const requested = options.binaryPath ?? 'agy';
    const program = path.isAbsolute(requested) ? requested : (options.resolveCommand ?? resolveOnPath)(requested);
    const plan = planSpawn(program, options.args ?? ['acp'], process.platform);
    this.child = spawn(plan.file, plan.args, {
      cwd: options.cwd, env: buildAgyEnv(options.parentEnv ?? process.env, options.env), stdio: ['pipe', 'pipe', 'pipe'],
      // Node refuses .cmd/.bat without a shell (spawn EINVAL); args are fixed words, never user text.
      shell: plan.shell,
      // Own process group on POSIX: agy's tool children outlive it, and kill(-pid) reaches them without hitting ours. Windows: taskkill /T.
      detached: process.platform !== 'win32', windowsHide: true,
    });
    // If YouCoded crashes, the next launch sweeps recorded groups (orphan-groups.ts).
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
      const done = () => this.finish(code, signal, new AgyProcessError(`agy ACP exited (${code ?? signal ?? 'unknown'})`, 'exited', this.stderr, code ?? signal ?? null));
      if (this.child.stdout.destroyed || this.child.stdout.readableEnded) { done(); return; }
      const timer = setTimeout(done, EXIT_DRAIN_MS);
      (timer as { unref?: () => void }).unref?.();
      this.child.stdout.once('close', () => { clearTimeout(timer); done(); });
    });
  }

  /** A missing folder reports the same ENOENT as a missing program, so the folder is checked. */
  private async spawnFailed(cwd: string, error: Error): Promise<void> {
    const gone = await stat(cwd).then(() => false, (e: NodeJS.ErrnoException) => e.code === 'ENOENT' || e.code === 'ENOTDIR');
    this.finish(null, null, gone ? new AgyProcessError(agyFolderMissing(cwd), 'folder-missing') : new AgyProcessError(`agy could not be started: ${error.message}`, 'spawn-failed', this.stderr));
  }

  get stderrTail(): string { return this.stderr; }
  get running(): boolean { return !this.closed && !this.exited; }

  setRequestHandler(handler: AgyRequestHandler | null): void { this.requestHandler = handler; }

  /** `timeoutMs` is for startup calls only (a silent agy left the chat "starting" forever); a turn can run as long as the work does. */
  request<T = unknown>(method: string, params: unknown = {}, timeoutMs?: number): Promise<T> {
    if (!this.running || !this.child.stdin.writable) return Promise.reject(new AgyProcessError('agy ACP process is not running', 'not-running', this.stderr));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const arm = (): void => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          if (!this.pending.delete(id)) return;
          // Say only what was observed; the cause is unknown.
          reject(new AgyProcessError(`agy did not answer ${method} in ${Math.round((timeoutMs ?? 0) / 1000)} s`, 'timed-out', this.stderr));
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

  // No fs or terminal: agy runs its own tools in its own sandbox. `auth.terminal` false = browser sign-in only.
  // Without `elicitation.form` agy's question tool never asks; no `url`, so it sends no link forms.
  initialize(): Promise<AcpInitializeResult> {
    return this.request<AcpInitializeResult>('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'youcoded', version: '1' },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, auth: { terminal: false }, elicitation: { form: {} } },
    }, this.handshakeTimeoutMs);
  }

  /** agy opens the browser; resolves when sign-in finishes. */
  authenticate(methodId = 'oauth-personal'): Promise<unknown> { return this.request('authenticate', { methodId }); }
  /** Signs agy out for every program on this computer. */
  logout(): Promise<unknown> { return this.request('logout', {}, this.handshakeTimeoutMs); }

  newSession(cwd: string, systemPromptAppend?: string, mcpServers: AcpMcpServer[] = []): Promise<AcpSessionSetup> {
    // Carries context into a new conversation; the spec's `systemPrompt` field is accepted and silently ignored.
    const meta = systemPromptAppend ? { _meta: { antigravity: { systemPrompt: { append: systemPromptAppend } } } } : {};
    return this.request<AcpSessionSetup>('session/new', { cwd, mcpServers, ...meta }, this.handshakeTimeoutMs);
  }
  /** configId 'model' takes a FAMILY id, 'thought_level' a level. A rejected value is a JSON-RPC error in agy's words. */
  setConfigOption(sessionId: string, configId: string, value: string): Promise<{ configOptions?: unknown[] }> {
    return this.request('session/set_config_option', { sessionId, configId, value }, this.handshakeTimeoutMs);
  }
  /** Resolves when the turn ENDS; a second call mid-turn steers the running turn. */
  prompt(sessionId: string, prompt: AcpContentBlock[]): Promise<AcpPromptResult> { return this.request<AcpPromptResult>('session/prompt', { sessionId, prompt }); }
  /** The pending prompt then resolves `cancelled`. */
  cancel(sessionId: string): boolean { return this.notify('session/cancel', { sessionId }); }
  /** Re-attach with no replay. */
  resume(sessionId: string, cwd: string, mcpServers: AcpMcpServer[] = []): Promise<AcpSessionSetup> { return this.request<AcpSessionSetup>('session/resume', { sessionId, cwd, mcpServers }, this.handshakeTimeoutMs); }
  /** Re-attach and replay the conversation as chunk notifications. */
  load(sessionId: string, cwd: string, mcpServers: AcpMcpServer[] = []): Promise<AcpSessionSetup> { return this.request<AcpSessionSetup>('session/load', { sessionId, cwd, mcpServers }, this.handshakeTimeoutMs); }
  /** Only conversations made through the CLI/ACP. */
  list(cwd: string): Promise<{ sessions?: Array<{ sessionId: string; cwd?: string; title?: string; updatedAt?: string }> }> { return this.request('session/list', { cwd }, this.handshakeTimeoutMs); }
  closeSession(sessionId: string): Promise<unknown> { return this.request('session/close', { sessionId }); }

  /** Ends stdin (agy exits when the pipe closes), kills only after `closeGraceMs`. There is no ACP 'shutdown' method. */
  async close(): Promise<void> {
    if (this.exited) return;
    this.closed = true;
    const gone = new Promise<void>((resolve) => this.exitWaiters.push(resolve));
    try { this.child.stdin.end(); } catch { /* benign: already closed */ }
    // A wedged agy ignores its closed pipe: kill the whole tree. Hard cap because quit awaits every close.
    let hardCap: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      this.killTree();
      hardCap = setTimeout(() => this.finish(null, null, new AgyProcessError('agy did not exit after it was killed', 'exited', this.stderr)), CLOSE_HARD_CAP_MS);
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
    if (typeof method === 'string') { this.emit('notification', { method, params: message.params } satisfies AgyNotification); return; }
    // Unknown message kinds are ignored.
  }

  private settle(id: JsonRpcId, message: JsonRpcMessage): void {
    const waiting = this.pending.get(id);
    if (!waiting) return;
    this.pending.delete(id);
    if (message.error) waiting.reject(new AcpRpcError(message.error.code, message.error.message, message.error.data));
    else waiting.resolve(message.result);
  }

  private async answerAgentRequest(request: AgyAgentRequest): Promise<void> {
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

  private finish(code: number | null, signal: NodeJS.Signals | null, reason: AgyProcessError): void {
    if (this.exited) return;
    this.exited = true;
    this.closed = true;
    // agy's tool children outlive it, even after a clean exit. Probe first: a live group's id cannot be reused as a pid, so a group
    // that still answers is ours; one that does not must not be signalled.
    if (process.platform !== 'win32' && this.child.pid) {
      try { process.kill(-this.child.pid, 0); process.kill(-this.child.pid, 'SIGKILL'); } catch { /* benign: no member left */ }
    }
    // Swept, so nothing is left for the next launch.
    if (this.child.pid && process.platform !== 'win32') void this.groups?.remove(this.child.pid);
    for (const { reject } of this.pending.values()) reject(reason);
    this.pending.clear();
    this.emit('exit', { code, signal, stderr: this.stderr } satisfies AgyExit);
    for (const wake of this.exitWaiters.splice(0)) wake();
  }
}
