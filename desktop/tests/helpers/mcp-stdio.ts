// Speaks to a tool server the way Claude Code does: spawn the command from the deployed config and
// exchange newline-framed JSON-RPC over stdio. Shared by every "tools offered to Claude Code" test.
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';

export interface McpClient {
  child: ChildProcess;
  /** Send a request and wait for its answer. Rejects on timeout or if the server exits first. */
  request(method: string, params?: unknown, timeoutMs?: number): Promise<any>;
  callTool(name: string, args?: unknown, timeoutMs?: number): Promise<any>;
  /** A message with no id (the server must never answer one). */
  notify(method: string, params?: unknown): void;
  /** Raw bytes to the server, for unparseable input. */
  sendRaw(text: string): void;
  /** The id the most recent request used (for cancelling it). */
  lastId(): number;
  /** Messages the server sent that answer no request (a notification must never be answered). */
  stray(): any[];
  stderr(): string;
}

const live = new Set<ChildProcess>();

/** Stop every server a test started. Call from afterEach. */
export function stopAllMcp(): void {
  for (const c of live) c.kill();
  live.clear();
}

export function startMcp(command: string, args: string[], env: Record<string, string | undefined> = {}): McpClient {
  const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  live.add(child);
  let err = '';
  child.stderr!.setEncoding('utf8');
  child.stderr!.on('data', (c: string) => { err += c; });
  const pending = new Map<number, { resolve: (m: any) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
  // WHY: a killed server must not leave a request timer running past the test.
  child.on('exit', () => {
    for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new Error('server exited')); }
    pending.clear();
  });
  const stray: any[] = [];
  let buf = '';
  child.stdout!.setEncoding('utf8');
  child.stdout!.on('data', (chunk: string) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      const p = pending.get(msg.id);
      if (p) { clearTimeout(p.timer); pending.delete(msg.id); p.resolve(msg); } else stray.push(msg);
    }
  });
  let n = 0;
  const request: McpClient['request'] = (method, params, timeoutMs = 8000) => {
    const id = ++n;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`no reply to ${method} within ${timeoutMs}ms; stderr: ${err}`)), timeoutMs);
      pending.set(id, { resolve, reject, timer });
      child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  };
  return {
    child,
    request,
    callTool: (name, args, timeoutMs) => request('tools/call', { name, arguments: args }, timeoutMs),
    notify: (method, params) => { child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n'); },
    sendRaw: (text) => { child.stdin!.write(text); },
    lastId: () => n,
    stray: () => stray,
    stderr: () => err,
  };
}

/** Start the server named in a deployed `--mcp-config` file, exactly as Claude Code would. */
export function startFromConfig(configPath: string, serverId?: string, extraEnv: Record<string, string> = {}): McpClient {
  const servers = JSON.parse(fs.readFileSync(configPath, 'utf8')).mcpServers;
  const cfg = servers[serverId ?? Object.keys(servers)[0]];
  return startMcp(cfg.command, cfg.args, { ...cfg.env, ...extraEnv });
}
