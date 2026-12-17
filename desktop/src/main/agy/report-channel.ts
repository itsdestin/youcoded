// The private channel the reporter plugin (reporter-plugin.ts) sends to: one local socket for the app, one secret per running `agy`.
// WHY a socket of its own, not HookRelay's: that one trusts a session id anybody can write. Here a report counts only with the secret
// given to that one chat's process, so another program on the computer (or another chat) cannot put anything into a chat.
import { randomBytes } from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { hookPipeName } from '../hook-relay';
import { relistenIfDeleted } from '../socket-repair';
import { isRecord } from './acp-types';
import { REPORT_RUNTIME_ENV, REPORT_SOCKET_ENV, REPORT_TOKEN_ENV } from './reporter-plugin';
import { failureKind } from './helpers';

/** What one hook run said. `conversation` is the agent it is about, `root` the chat's own Antigravity conversation. */
export interface AgyReport {
  event: 'PostToolUse' | 'Stop';
  root: string;
  conversation: string;
  call?: { id: string; name: string; args: Record<string, unknown> };
  result?: string;
  error?: string;
  /** Stop only: nothing is left running, background work and sub-agents included. */
  idle?: boolean;
  /** Stop only: Antigravity's own word for why it stopped. */
  reason?: string;
}

/** One chat's line: what its `agy` process must be given, and how to stop listening. */
export interface AgyReportLine { env: Record<string, string>; close(): void }

/** Far above what the script sends (it shortens long text itself). Past it the sender is cut off, so memory stays bounded. */
const MAX_LINE_BYTES = 512 * 1024;
const MAX_CONNECTIONS = 64;
const SENDER_IDLE_MS = 5000;
const EVENTS = new Set(['PostToolUse', 'Stop']);

const text = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);

function asReport(m: Record<string, unknown>): AgyReport | null {
  const root = text(m.root);
  const conversation = text(m.conversation);
  if (m.v !== 1 || !root || !conversation || !EVENTS.has(m.event as string)) return null;
  const raw = isRecord(m.call) ? m.call : {};
  const id = text(raw.id);
  const name = text(raw.name);
  if (m.event !== 'Stop' && (!id || !name)) return null;
  return {
    event: m.event as AgyReport['event'], root, conversation,
    ...(id && name ? { call: { id, name, args: isRecord(raw.args) ? raw.args : {} } } : {}),
    ...(typeof m.result === 'string' ? { result: m.result } : {}), ...(text(m.error) ? { error: text(m.error) } : {}),
    ...(typeof m.idle === 'boolean' ? { idle: m.idle } : {}), ...(text(m.reason) ? { reason: text(m.reason) } : {}),
  };
}

export class AgyReportChannel {
  private readonly lines = new Map<string, (report: AgyReport) => void>();
  // WHY all kept: closing a Unix socket server deletes whatever file is at its path, which would be its replacement's (socket-repair.ts).
  private readonly servers: net.Server[] = [];
  private listening: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(private readonly socketPath: string = reportSocketPath(), private readonly runtime: string = process.execPath,
    private readonly log?: (message: string, data?: Record<string, unknown>) => void) {}

  /** Open a line for one `agy` process. Null when there is no safe place to listen: the chat then runs without reports. */
  async open(onReport: (report: AgyReport) => void): Promise<AgyReportLine | null> {
    // WHY at every chat start: it starts the listener the first time, and puts the socket file back if something cleaned it away.
    // WHY the catch: one failure must not stop every later chat from trying again.
    this.listening = this.listening.then(() => this.listen()).catch((error) => { this.log?.('antigravity reports: could not listen', { error: failureKind(error) }); });
    await this.listening;
    if (this.stopped || !this.servers.length) return null;
    const token = randomBytes(32).toString('hex');
    this.lines.set(token, onReport);
    return {
      env: { [REPORT_SOCKET_ENV]: this.socketPath, [REPORT_TOKEN_ENV]: token, [REPORT_RUNTIME_ENV]: this.runtime },
      close: () => { this.lines.delete(token); },
    };
  }

  stop(): void {
    this.stopped = true;
    this.lines.clear();
    for (const server of this.servers.splice(0)) server.close();
  }

  private async listen(): Promise<void> {
    if (this.stopped) return;
    const server = process.platform === 'win32'
      ? (this.servers.length ? null : await this.listenOnPipe())
      : await relistenIfDeleted(this.socketPath, () => this.createServer(), { fileMode: 0o600, stillWanted: () => !this.stopped });
    if (server) this.servers.push(server);
  }

  private listenOnPipe(): Promise<net.Server | null> {
    return new Promise((resolve) => {
      const server = this.createServer();
      server.on('error', () => resolve(null)); // stays attached: a later accept error must not throw in main
      server.listen(this.socketPath, () => resolve(server));
    });
  }

  private createServer(): net.Server {
    const server = net.createServer((socket) => {
      const chunks: Buffer[] = [];
      let size = 0;
      socket.setTimeout(SENDER_IDLE_MS, () => socket.destroy());
      socket.on('error', () => { /* benign: a sender that went away; its report is simply missing */ });
      socket.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_LINE_BYTES) { socket.destroy(); return; }
        chunks.push(chunk);
        if (chunk[chunk.length - 1] !== 0x0a) return; // JSON holds no raw line break, so one can only be the end
        socket.destroy();
        this.receive(Buffer.concat(chunks).toString('utf8'));
      });
    });
    server.maxConnections = MAX_CONNECTIONS;
    return server;
  }

  private receive(line: string): void {
    let message: unknown;
    try { message = JSON.parse(line); } catch { return; /* benign: not one of ours */ }
    if (!isRecord(message) || typeof message.token !== 'string') return;
    const onReport = this.lines.get(message.token);
    const report = onReport && asReport(message);
    if (!report) return;
    // WHY caught: this runs inside a socket's event, where a fault in drawing one report would otherwise reach the whole app.
    try { onReport(report); } catch (error) { this.log?.('an antigravity report could not be used', { error: failureKind(error) }); }
  }
}

/** Beside the app's hook socket, in the folder only this user can enter. WHY random: nothing can be waiting at the name already. */
function reportSocketPath(): string {
  const name = `agy-reports-${process.pid}-${randomBytes(4).toString('hex')}`;
  return process.platform === 'win32' ? `\\\\.\\pipe\\youcoded-${name}` : path.join(path.dirname(hookPipeName()), `${name}.sock`);
}
