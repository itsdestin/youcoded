import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { EventEmitter } from 'node:events';

export type JsonRpcId = string | number;
export interface JsonRpcError { code: number; message: string; data?: unknown }
export interface JsonRpcMessage { jsonrpc: '2.0'; id?: JsonRpcId; method?: string; params?: unknown; result?: unknown; error?: JsonRpcError }
export interface AgyClientOptions { binaryPath?: string; cwd: string; stderrLimit?: number }
export interface AgyNotification { method: string; params: unknown }
export interface AgyAgentRequest { method: string; params: unknown }

/** A narrow ACP stdio client. WHY: agy owns its agent loop; this module only speaks its documented protocol. */
export class AgyAcpClient extends EventEmitter {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly decoder = new StringDecoder('utf8');
  private input = '';
  private nextId = 1;
  private readonly pending = new Map<JsonRpcId, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private stderr = '';
  private readonly stderrLimit: number;
  private closed = false;

  constructor(options: AgyClientOptions) {
    super();
    this.stderrLimit = options.stderrLimit ?? 16_384;
    this.child = spawn(options.binaryPath ?? 'agy', ['acp'], { cwd: options.cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child.stdout.on('data', (chunk: Buffer) => this.consume(this.decoder.write(chunk)));
    this.child.stderr.on('data', (chunk: Buffer) => {
      this.stderr = (this.stderr + chunk.toString('utf8')).slice(-this.stderrLimit);
      this.emit('stderr', this.stderr);
    });
    this.child.once('error', (error) => this.failAll(error));
    this.child.once('exit', (code, signal) => {
      this.closed = true;
      this.failAll(new Error(`agy ACP exited (${code ?? signal ?? 'unknown'})`));
      this.emit('exit', { code, signal, stderr: this.stderr });
    });
  }

  get stderrTail(): string { return this.stderr; }

  request<T = unknown>(method: string, params: unknown = {}): Promise<T> {
    if (this.closed || !this.child.stdin.writable) return Promise.reject(new Error('agy ACP process is not running'));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
      const message: JsonRpcMessage = { jsonrpc: '2.0', id, method, params };
      this.child.stdin.write(`${JSON.stringify(message)}\n`, (error) => {
        if (error) { this.pending.delete(id); reject(error); }
      });
    });
  }

  notify(method: string, params: unknown = {}): void {
    if (this.closed || !this.child.stdin.writable) throw new Error('agy ACP process is not running');
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  answer(id: JsonRpcId, result: unknown): void { this.writeResponse({ jsonrpc: '2.0', id, result }); }
  answerError(id: JsonRpcId, error: JsonRpcError): void { this.writeResponse({ jsonrpc: '2.0', id, error }); }

  async initialize(): Promise<unknown> {
    return this.request('initialize', { protocolVersion: 1, clientInfo: { name: 'youcoded', version: '1' }, clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false }, terminal: false, auth: { terminal: false },
    } });
  }
  async newSession(cwd: string, setModel?: string): Promise<unknown> {
    const created = await this.request<{ sessionId?: string }>('session/new', { cwd, mcpServers: [] });
    // WHY: the recorded ACP contract sets the model with a separate session/set_model request.
    if (setModel && created.sessionId) await this.request('session/set_model', { sessionId: created.sessionId, modelId: setModel });
    return created;
  }
  prompt(sessionId: string, prompt: unknown[]): Promise<unknown> { return this.request('session/prompt', { sessionId, prompt }); }
  cancel(sessionId: string): void { this.notify('session/cancel', { sessionId }); }
  resume(sessionId: string, cwd: string): Promise<unknown> { return this.request('session/resume', { sessionId, cwd }); }
  load(sessionId: string, cwd: string): Promise<unknown> { return this.request('session/load', { sessionId, cwd }); }
  async close(): Promise<void> {
    if (this.closed) return;
    try { await this.request('shutdown', {}); } catch { /* benign: process exit is the fallback when ACP rejects shutdown */ }
    this.closed = true;
    this.child.stdin.end();
    this.child.kill();
  }

  private consume(text: string): void {
    this.input += text;
    for (;;) {
      const newline = this.input.indexOf('\n');
      if (newline < 0) return;
      const line = this.input.slice(0, newline).trim(); this.input = this.input.slice(newline + 1);
      if (!line) continue;
      let message: JsonRpcMessage;
      try { message = JSON.parse(line) as JsonRpcMessage; } catch { this.emit('protocol-error', new Error('Invalid JSON-RPC line')); continue; }
      if (message.id !== undefined && message.method === undefined) {
        const pending = this.pending.get(message.id);
        if (!pending) continue;
        this.pending.delete(message.id);
        if (message.error) pending.reject(new Error(`ACP ${message.error.code}: ${message.error.message}`)); else pending.resolve(message.result);
      } else if (message.method && message.id !== undefined) this.emit('request', { id: message.id, method: message.method, params: message.params } satisfies AgyAgentRequest & { id: JsonRpcId });
      else if (message.method) this.emit('notification', { method: message.method, params: message.params } satisfies AgyNotification);
    }
  }
  private writeResponse(message: JsonRpcMessage): void {
    if (this.closed || !this.child.stdin.writable) throw new Error('agy ACP process is not running');
    this.child.stdin.write(`${JSON.stringify(message)}\n`);
  }
  private failAll(error: Error): void {
    for (const { reject } of this.pending.values()) reject(error);
    this.pending.clear();
  }
}
