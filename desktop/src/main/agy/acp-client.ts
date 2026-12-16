import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { EventEmitter } from 'node:events';
import { resolveCommand as resolveOnPath, shouldUseShell } from '../prerequisite-installer';
import { isInheritedSessionVar } from '../inherited-session-env';
import { killTree } from './kill-tree';
import type { AgyGroupRecorder } from './orphan-groups';
import {
  AcpRpcError, AgyProcessError, isRecord,
  type AcpContentBlock, type AcpInitializeResult, type AcpMcpServer, type AcpPromptResult,
  type AcpSessionSetup, type JsonRpcId, type JsonRpcMessage,
} from './acp-types';

export { AcpRpcError, AgyProcessError } from './acp-types';

// WHY the whole environment, less a short list (it used to be an allow-list): agy runs the person's own commands, and with only a few
// names let through, git over SSH (SSH_AUTH_SOCK) and Android or Java builds (ANDROID_HOME, JAVA_HOME) failed in an Antigravity chat
// but worked in a Claude one. Same rule as Claude Code sessions (inherited-session-env.ts), plus the two lists below.

// Variables that would make agy work under another account than the subscription the person signed in with: an API key, the switches
// to Google Cloud billing, another server. All are names found in the 1.5.32 program. GOOGLE_APPLICATION_CREDENTIALS and
// GOOGLE_CLOUD_PROJECT stay: they are the person's own cloud tools' settings, and agy's messages tie that sign-in to AGY_ADC_AUTH.
const OTHER_SIGN_IN = new Set([
  'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'AGY_ADC_AUTH', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_GENAI_USE_ENTERPRISE', 'GOOGLE_GEMINI_BASE_URL',
  // WHY: the 1.5.32 program logs "Overriding CloudCodeServerURL via CLOUD_CODE_URL"; set, it would send the chat to another server.
  'CLOUD_CODE_URL',
]);
// The app's private channels and another chat's identity. For a Claude session pty-worker.js REPLACES the CLAUDE_DESKTOP_ pair; agy gets
// none, so an inherited one would report into a stranger's chat. ANTIGRAVITY_ names are what agy gives the commands it runs (`misc`
// recording: conversation id, CSRF token...), inherited when the app is started from inside an Antigravity chat.
const APP_PRIVATE_PREFIX = ['YOUCODED_', 'CLAUDE_DESKTOP_', 'CLAUDE_CODE_MESSAGING_', 'ANTIGRAVITY_'];

/** The environment for `agy`: the app's own, minus the above, plus what the caller adds (a caller may name a YOUCODED_ variable on purpose). */
export function buildAgyEnv(parent: NodeJS.ProcessEnv, extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  const never = (name: string) => isInheritedSessionVar(name) || OTHER_SIGN_IN.has(name.toUpperCase());
  const inheritedOnly = (name: string) => APP_PRIVATE_PREFIX.some((p) => name.toUpperCase().startsWith(p));
  for (const [name, value] of Object.entries(parent)) if (value !== undefined && !never(name) && !inheritedOnly(name)) out[name] = value;
  for (const [name, value] of Object.entries(extra)) if (value !== undefined && !never(name)) out[name] = value;
  return out;
}

export interface AgyClientOptions {
  /** Path to the `agy` program. Injectable so tests run a fake; resolved by the caller (never read from ~/.gemini). */
  binaryPath?: string;
  /** Turns a bare program name into a full path (default: the app's PATH lookup, `prerequisite-installer.resolveCommand`). Skipped when `binaryPath` is absolute. */
  resolveCommand?: (command: string) => string;
  /** Arguments after the program. Default `['acp']`. */
  args?: string[];
  cwd: string;
  /** EXTRA variables for the child, added to the app's own environment (see buildAgyEnv). */
  env?: Record<string, string | undefined>;
  /** The environment passed on, before buildAgyEnv removes what must not go further. Default `process.env`; tests inject a poisoned one. */
  parentEnv?: NodeJS.ProcessEnv;
  /** Bytes of stderr kept (newest). Default 16 KiB. */
  stderrLimit?: number;
  /** Longest single protocol line accepted. A longer one is dropped with a protocol-error. Default 32 MiB. */
  maxLineBytes?: number;
  /** After close() ends stdin, how long the program may take to exit before it is killed. Default 2000 ms. */
  closeGraceMs?: number;
  /** After the kill, the longest close() still waits for the exit before it gives up and resolves anyway. Default 3000 ms. */
  closeHardCapMs?: number;
  /** How long a startup call (initialize, session/new, resume, load, set_model) may wait for agy's answer. Default 60000 ms. A prompt never times out. */
  handshakeTimeoutMs?: number;
  /** After the process exits, how long to wait for its remaining stdout before reporting the exit. Default 250 ms. */
  exitDrainMs?: number;
  /** Crash backstop: told the child's process group at spawn and when it ends (see orphan-groups.ts). Absent = none. */
  groups?: AgyGroupRecorder;
}

export interface AgyNotification { method: string; params: unknown }
export interface AgyAgentRequest { id: JsonRpcId; method: string; params: unknown }
export interface AgyExit { code: number | null; signal: NodeJS.Signals | null; stderr: string }

/**
 * Answers an agent->client request. Return the JSON-RPC `result`, or throw `AcpRpcError` for an error answer.
 * Any other throw becomes -32603. With no handler set, a permission ask or a question is answered cancelled and any other
 * method -32601, so the agent is never left waiting on us.
 */
export type AgyRequestHandler = (request: AgyAgentRequest) => unknown | Promise<unknown>;

const METHOD_NOT_FOUND = -32601;
const INTERNAL_ERROR = -32603;

/**
 * A narrow ACP stdio client: newline-delimited JSON-RPC 2.0 to ONE `agy acp` process (one per chat).
 * WHY narrow: Antigravity owns its agent loop, tools and sandbox; this module only speaks its documented protocol
 * and never touches its credentials or files (Terms §6; investigation 03-the-map.md §7).
 *
 * Events: 'notification' (AgyNotification), 'exit' (AgyExit), 'stderr' (chunk text), 'protocol-error' (Error).
 * No event is named 'error', so an unlistened one can never throw out of the emitter.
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
  private readonly exitDrainMs: number;
  private readonly closeHardCapMs: number;
  private readonly handshakeTimeoutMs: number;
  private readonly groups: AgyGroupRecorder | undefined;
  private requestHandler: AgyRequestHandler | null = null;
  private closed = false;
  /** Secret values handed to agy with our tool servers (see keepSecret). */
  private readonly secrets = new Set<string>();
  private exited = false;
  private readonly exitWaiters: Array<() => void> = [];

  constructor(options: AgyClientOptions) {
    super();
    this.stderrLimit = options.stderrLimit ?? 16_384;
    this.maxLineBytes = options.maxLineBytes ?? 32 * 1024 * 1024;
    this.closeGraceMs = options.closeGraceMs ?? 2000;
    this.exitDrainMs = options.exitDrainMs ?? 250;
    this.closeHardCapMs = options.closeHardCapMs ?? 3000;
    this.handshakeTimeoutMs = options.handshakeTimeoutMs ?? 60_000;
    this.groups = options.groups;
    // WHY resolve here: a bare 'agy' fails on Windows when it is a .cmd shim; other spawn sites go through the same
    // PATH lookup (github-client, claude-account). An absolute binaryPath is used as given.
    const requested = options.binaryPath ?? 'agy';
    const program = path.isAbsolute(requested) ? requested : (options.resolveCommand ?? resolveOnPath)(requested);
    this.child = spawn(program, options.args ?? ['acp'], {
      cwd: options.cwd, env: buildAgyEnv(options.parentEnv ?? process.env, options.env), stdio: ['pipe', 'pipe', 'pipe'],
      // WHY: Node refuses .cmd/.bat without a shell (CVE-2024-27980 → spawn EINVAL); the args are fixed words, never user text.
      shell: shouldUseShell(program, process.platform),
      // WHY its own process group on POSIX: agy runs the user's tools as children; killing only agy left a `sleep 40` running under init
      // (confirmed with the real agy). As group leader, a kill of -pid reaches the tools too, and never our own group. Windows: taskkill /T.
      detached: process.platform !== 'win32', windowsHide: true,
    });
    // WHY recorded at spawn: if YouCoded crashes, nothing else knows this group exists; the next launch sweeps what is left (orphan-groups.ts).
    if (this.child.pid && process.platform !== 'win32') void this.groups?.record(this.child.pid);
    this.child.stdout.on('data', (chunk: Buffer) => {
      // WHY any output restarts the startup limit: a slow cold start or the replay of a long chat streams lines for longer than the
      // limit; only true silence (nothing at all from agy for the whole limit) means it is not answering.
      for (const waiting of this.pending.values()) waiting.rearm?.();
      this.consume(this.decoder.write(chunk));
    });
    this.child.stderr.on('data', (chunk: Buffer) => {
      const text = this.errDecoder.write(chunk);
      // WHY on the joined text: a secret split across two chunks is whole again here.
      this.stderr = this.hideSecrets(this.stderr + text).slice(-this.stderrLimit);
      this.emit('stderr', this.hideSecrets(text));
    });
    // WHY: a write to a process that already died raises EPIPE on stdin; unhandled it would crash main.
    this.child.stdin.on('error', () => { /* benign: the exit handler reports the death and fails pending requests */ });
    // WHY: 'error' means spawn failure (e.g. ENOENT) — no 'exit' follows one.
    this.child.once('error', (error) => this.finish(null, null, new AgyProcessError(`agy could not be started: ${error.message}`, 'spawn-failed', this.stderr)));
    // WHY wait for stdout to close (bounded): 'exit' can fire before the last stdout bytes are read, and a crash
    // would otherwise drop the final streamed lines. A child that keeps the pipe open (a grandchild holding it)
    // must not hold us forever, so the wait is capped.
    this.child.once('exit', (code, signal) => {
      const done = () => this.finish(code, signal, new AgyProcessError(`agy ACP exited (${code ?? signal ?? 'unknown'})`, 'exited', this.stderr));
      if (this.child.stdout.destroyed || this.child.stdout.readableEnded) { done(); return; }
      const timer = setTimeout(done, this.exitDrainMs);
      (timer as { unref?: () => void }).unref?.();
      this.child.stdout.once('close', () => { clearTimeout(timer); done(); });
    });
  }

  get stderrTail(): string { return this.stderr; }
  get running(): boolean { return !this.closed && !this.exited; }

  /** Install the one handler that answers the agent's own requests (permission asks, and any fs/terminal ask). */
  setRequestHandler(handler: AgyRequestHandler | null): void { this.requestHandler = handler; }

  /**
   * `timeoutMs` is for STARTUP calls only (the handshake); a prompt stays open-ended (a turn can run for as long as the work does).
   * WHY a timeout at all: an agy that never answers `initialize`/`session/new` left the chat on "starting" forever with no message.
   */
  request<T = unknown>(method: string, params: unknown = {}, timeoutMs?: number): Promise<T> {
    if (!this.running || !this.child.stdin.writable) return Promise.reject(new AgyProcessError('agy ACP process is not running', 'not-running', this.stderr));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const arm = (): void => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          if (!this.pending.delete(id)) return;
          // WHY only what was observed: no answer within the limit is all we know; the cause is not guessed.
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
        if (error && this.pending.delete(id)) { if (timer) clearTimeout(timer); reject(error); }
      });
    });
  }

  /** Fire-and-forget notification. Returns false (never throws) when the process is gone. */
  notify(method: string, params: unknown = {}): boolean {
    if (!this.running || !this.child.stdin.writable) return false;
    this.write({ jsonrpc: '2.0', method, params });
    return true;
  }

  // The client does not declare fs or terminal: the agent runs its own tools in its own sandbox and nothing of
  // ours executes a command for it (map §2). `auth.terminal` false = browser sign-in only.
  // WHY `elicitation.form`: without it agy's question tool never asks (it stays `pending`); `url` is not declared, so agy sends no link forms.
  initialize(): Promise<AcpInitializeResult> {
    return this.request<AcpInitializeResult>('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'youcoded', version: '1' },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false, auth: { terminal: false }, elicitation: { form: {} } },
    }, this.handshakeTimeoutMs);
  }

  /** Browser sign-in: agy opens the browser itself; this resolves when it finishes. Never reads or stores a token. */
  authenticate(methodId = 'oauth-personal'): Promise<unknown> { return this.request('authenticate', { methodId }); }

  async newSession(cwd: string, setModel?: string, systemPromptAppend?: string, mcpServers: AcpMcpServer[] = []): Promise<AcpSessionSetup> {
    this.keepSecret(mcpServers);
    // WHY _meta.antigravity.systemPrompt.append: Phase 0 (05-answers-and-phase0.md, row 11) proved it carries context into a new
    // conversation, while the spec's own `systemPrompt` field is accepted and silently ignored. Used to re-seed a moved/lost chat.
    const meta = systemPromptAppend ? { _meta: { antigravity: { systemPrompt: { append: systemPromptAppend } } } } : {};
    const created = await this.request<AcpSessionSetup>('session/new', { cwd, mcpServers, ...meta }, this.handshakeTimeoutMs);
    // WHY a separate request: the recorded contract sets the model with session/set_model after session/new.
    if (setModel && created?.sessionId) {
      try {
        await this.setModel(created.sessionId, setModel);
      } catch (error) {
        // WHY close, then rethrow: the caller never receives `created`, so it could not close the session itself and agy
        // would keep an orphan. The set_model error is the one worth reporting; a failed close adds nothing to it.
        await this.closeSession(created.sessionId).catch(() => { /* benign: the model error below is what the caller needs */ });
        throw error;
      }
    }
    return created;
  }
  /**
   * ACP `session/set_config_option` (configId 'model' = a FAMILY id, 'thought_level' = a level). agy answers the FULL updated configOptions
   * (measured 2026-12-14); a rejected value is a JSON-RPC error in agy's own words.
   */
  setConfigOption(sessionId: string, configId: string, value: string): Promise<{ configOptions?: unknown[] }> {
    return this.request('session/set_config_option', { sessionId, configId, value }, this.handshakeTimeoutMs);
  }
  /** Legacy composite-id switch (`gemini-4-neon-high`). Kept only for a saved chat whose model is such an id. */
  setModel(sessionId: string, modelId: string): Promise<unknown> { return this.request('session/set_model', { sessionId, modelId }, this.handshakeTimeoutMs); }
  /** Resolves when the turn ENDS (stop reason); output streams meanwhile as 'notification' events. A second call mid-turn steers the running turn. */
  prompt(sessionId: string, prompt: AcpContentBlock[]): Promise<AcpPromptResult> { return this.request<AcpPromptResult>('session/prompt', { sessionId, prompt }); }
  /** Ask the agent to stop the turn; the pending prompt then resolves with stop reason `cancelled`. */
  cancel(sessionId: string): boolean { return this.notify('session/cancel', { sessionId }); }
  /** Re-attach with no replay (the agent remembers the earlier turns itself). */
  resume(sessionId: string, cwd: string, mcpServers: AcpMcpServer[] = []): Promise<AcpSessionSetup> { this.keepSecret(mcpServers); return this.request<AcpSessionSetup>('session/resume', { sessionId, cwd, mcpServers }, this.handshakeTimeoutMs); }
  /** Re-attach AND replay the whole conversation as user/agent chunk notifications. */
  load(sessionId: string, cwd: string, mcpServers: AcpMcpServer[] = []): Promise<AcpSessionSetup> { this.keepSecret(mcpServers); return this.request<AcpSessionSetup>('session/load', { sessionId, cwd, mcpServers }, this.handshakeTimeoutMs); }
  /** Conversations agy has saved for a folder (only ones made through the CLI/ACP; editor-made ones are absent). */
  list(cwd: string): Promise<{ sessions?: Array<{ sessionId: string; cwd?: string; title?: string; updatedAt?: string }> }> { return this.request('session/list', { cwd }); }
  closeSession(sessionId: string): Promise<unknown> { return this.request('session/close', { sessionId }); }

  /**
   * Clean shutdown: end stdin (agy exits when its pipe closes), wait for the exit, and kill only if it does not
   * leave within `closeGraceMs`. Resolves once the process is gone; pending requests reject with AgyProcessError.
   * WHY not a 'shutdown' request: that is not an ACP method, and the old code always waited out its failure.
   */
  async close(): Promise<void> {
    if (this.exited) return;
    this.closed = true;
    const gone = new Promise<void>((resolve) => this.exitWaiters.push(resolve));
    try { this.child.stdin.end(); } catch { /* benign: already closed */ }
    // WHY escalation: a wedged agy ignores its closed pipe. SIGKILL the whole group (POSIX) / taskkill the tree (Windows: with shell:true a
    // plain kill() reaches only the shell). WHY a hard cap: quit awaits every close, so a process that survives even a kill must not hang it.
    let hardCap: ReturnType<typeof setTimeout> | undefined;
    const timer = setTimeout(() => {
      this.killTree();
      hardCap = setTimeout(() => this.finish(null, null, new AgyProcessError('agy did not exit after it was killed', 'exited', this.stderr)), this.closeHardCapMs);
      (hardCap as { unref?: () => void }).unref?.();
    }, this.closeGraceMs);
    (timer as { unref?: () => void }).unref?.();
    await gone;
    clearTimeout(timer);
    if (hardCap) clearTimeout(hardCap);
  }

  /** Kill agy and everything it started. Never our own group: the child is its own group leader (detached), so -pid is its group alone. */
  private killTree(): void { killTree(this.child); }

  /**
   * WHY: our tool servers carry a per-chat secret in their settings. agy's error text and stderr end up in the app log and on screen,
   * so if agy ever repeats those settings there (not seen in 1.5.32), the secret is blanked before anything else reads it.
   */
  private keepSecret(servers: AcpMcpServer[]): void {
    for (const server of servers) for (const { name, value } of server.env) if (/TOKEN|SECRET|KEY/i.test(name) && value) this.secrets.add(value);
  }
  private hideSecrets(text: string): string {
    let out = String(text);
    for (const secret of this.secrets) out = out.split(secret).join('[hidden]');
    return out;
  }

  private write(message: JsonRpcMessage, done?: (error?: Error | null) => void): void {
    this.child.stdin.write(`${JSON.stringify(message)}\n`, done);
  }

  /** WHY bytes, not characters: the limit is in bytes and non-ASCII text is up to 3 bytes per UTF-16 unit. The exact count is only taken when the length alone cannot decide (it is then cheap enough). */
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
        // A line with no end in sight past the cap is dropped (and its tail skipped) so memory stays bounded.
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
      // A complete line over the cap is refused too (it arrived in one piece, so the check above never saw it).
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
    // Anything else (no method, no usable id) is a kind we do not know; ignoring it is the contract.
  }

  private settle(id: JsonRpcId, message: JsonRpcMessage): void {
    const waiting = this.pending.get(id);
    if (!waiting) return;
    this.pending.delete(id);
    if (message.error) waiting.reject(new AcpRpcError(message.error.code, this.hideSecrets(message.error.message), message.error.data));
    else waiting.resolve(message.result);
  }

  private async answerAgentRequest(request: AgyAgentRequest): Promise<void> {
    const reply = (message: JsonRpcMessage) => { if (this.running && this.child.stdin.writable) this.write(message); };
    try {
      if (!this.requestHandler) {
        // WHY cancelled, never an allow: with no handler nobody has decided, and the safe answer to a permission ask is "no".
        if (request.method === 'session/request_permission') { reply({ jsonrpc: '2.0', id: request.id, result: { outcome: { outcome: 'cancelled' } } }); return; }
        // Same for a question: nobody is there to answer it.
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
    // WHY a sweep when agy is gone: its tool children keep running after agy exits by itself or crashes (the group outlives its leader).
    // WHY the existence probe first: the leader is already reaped, so a pid number could be reused by a stranger's process. A process group
    // id stays reserved while ANY member lives (the kernel never hands that number out as a new pid), so a group that still answers is
    // ours; one that does not is gone and must not be signalled. (Not skipped after a clean exit: an agy that exits on its closed pipe
    // can leave its tool children behind, which is exactly what this sweep is for - the probe is what makes that safe.)
    if (process.platform !== 'win32' && this.child.pid) {
      try { process.kill(-this.child.pid, 0); process.kill(-this.child.pid, 'SIGKILL'); } catch { /* benign: no member left */ }
    }
    // WHY forgotten here: the group was just swept (or was already gone), so a clean close leaves nothing for the next launch to judge.
    if (this.child.pid && process.platform !== 'win32') void this.groups?.remove(this.child.pid);
    for (const { reject } of this.pending.values()) reject(reason);
    this.pending.clear();
    this.emit('exit', { code, signal, stderr: this.stderr } satisfies AgyExit);
    for (const wake of this.exitWaiters.splice(0)) wake();
  }
}
