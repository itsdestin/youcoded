// The Browser tools for CLAUDE CODE sessions (spec §2 "Claude Code sessions").
//
// Claude Code runs the real `claude` CLI, which only learns tools through MCP.
// This file (1) runs a small local server in main that relays each tool call
// to the Browser worker through the SAME BrowserClient native sessions use,
// and (2) writes a dependency-free stdio MCP script + config that Claude Code
// spawns per session via `--mcp-config` (the SendUserLink / doc-comments
// pattern). The script advertises the tools from browser-tool-specs.ts
// (generated JSON Schema — never hand-copied) and forwards calls.
//
// WHY one deploy per app run, written at startup (not per session): the
// session-start path is synchronous and the main-process ratchet bans new
// blocking file writes (performance rule 1). The files are static for the run;
// a session that starts before they're ready simply starts without the Browser
// (logged), exactly like a failed SendUserLink deploy.
//
// Identity: every request carries the app's run token (a secret in the 0600
// config, never on argv) AND the desktop session id Claude Code inherited
// (CLAUDE_DESKTOP_SESSION_ID, set by pty-worker.js). Main accepts the call only
// for a live Claude Code session. An Antigravity chat never gets the run token:
// it has its own (issueChatToken), good for that one chat until it closes,
// because Antigravity keeps what it is given in its saved chats. A command the session's own Bash runs could
// read both — it is the same session, under the same Browser asks, so it gains
// nothing a model in that session lacks.
//
// Socket: Unix → a private 0700 directory ($XDG_RUNTIME_DIR/youcoded or
// /tmp/yc-<uid>), short enough for macOS's 104-byte socket path limit; Windows
// → a per-process named pipe. Token compared with timingSafeEqual.
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { randomBytes, timingSafeEqual } from 'crypto';
import { BROWSER_MCP_INSTRUCTIONS, BROWSER_TOOL_NAMES, browserToolsAsMcp } from './browser-tool-specs';
import type { RunResult } from './browser-tool-runners';
import { relistenIfDeleted } from '../socket-repair';
import type { ToolServerConfig } from '../agy/tool-files';

export const BROWSER_MCP_DIR = 'claude-code-browser-mcp';
/** Env names the deployed config passes to the script. */
const ENV_SOCKET = 'YOUCODED_BROWSER_SOCKET';
const ENV_TOKEN = 'YOUCODED_BROWSER_TOKEN';
const ENV_TOOLS = 'YOUCODED_BROWSER_TOOLS';
/** Requests larger than this are refused (args are small; images flow the other way). */
const MAX_REQUEST_BYTES = 256 * 1024;

export const BROWSER_RELAY_JS = String.raw`// YouCoded's Browser MCP server (claude-code-browser-mcp.ts). Dependency-free:
// a plain node process Claude Code spawns, with nothing beside it but the
// tools.json the app wrote. It relays each tool call to the YouCoded app over a
// private local socket; the app runs the browser and answers.
// stdout carries MCP protocol messages ONLY; diagnostics go to stderr.
'use strict';
var fs = require('fs');
var net = require('net');

var PROTOCOL_FALLBACK = '2025-06-18';
var SOCKET = process.env.YOUCODED_BROWSER_SOCKET || '';
var TOKEN = process.env.YOUCODED_BROWSER_TOKEN || '';
var SESSION = process.env.CLAUDE_DESKTOP_SESSION_ID || '';
var TOOLS = [];
var INSTRUCTIONS = '';
try {
  var spec = JSON.parse(fs.readFileSync(process.env.YOUCODED_BROWSER_TOOLS || '', 'utf8'));
  TOOLS = spec.tools || [];
  INSTRUCTIONS = spec.instructions || '';
} catch (e) {
  process.stderr.write('youcoded-browser: could not read the tool list: ' + (e && e.message) + '\n');
}

var inflight = {};

function write(msg) { process.stdout.write(JSON.stringify(msg) + '\n'); }
function result(id, res) { write({ jsonrpc: '2.0', id: id, result: res }); }
function failure(id, code, message) { write({ jsonrpc: '2.0', id: id, error: { code: code, message: message } }); }
function errorResult(id, text) { result(id, { content: [{ type: 'text', text: text }], isError: true }); }

function callTool(id, params) {
  var name = params && params.name;
  var known = false;
  for (var i = 0; i < TOOLS.length; i++) if (TOOLS[i].name === name) known = true;
  if (!known) { failure(id, -32602, 'Unknown tool: ' + String(name)); return; }
  if (!SOCKET || !TOKEN || !SESSION) {
    errorResult(id, 'The browser is only available inside the YouCoded app.');
    return;
  }
  var sock = net.connect(SOCKET);
  var buf = '';
  var done = false;
  inflight[String(id)] = sock;
  function finish(fn) {
    if (done) return;
    done = true;
    delete inflight[String(id)];
    try { sock.destroy(); } catch (e) { /* closed */ }
    fn();
  }
  sock.on('connect', function () {
    // WHY: preserve invalid falsy payloads for shared worker validation; only omission means {}.
    sock.write(JSON.stringify({ token: TOKEN, session: SESSION, tool: name, args: params.arguments === undefined ? {} : params.arguments }) + '\n');
  });
  // WHY: decode across chunks; per-chunk decoding turned a character split between two chunks into garbage.
  sock.setEncoding('utf8');
  sock.on('data', function (d) {
    buf += d;
    var nl = buf.indexOf('\n');
    if (nl < 0) return;
    var line = buf.slice(0, nl);
    finish(function () {
      var r;
      try { r = JSON.parse(line); } catch (e) { errorResult(id, 'The YouCoded app sent an unreadable answer.'); return; }
      var content = [{ type: 'text', text: String(r.text || '') }];
      if (r.image && r.image.data) content.push({ type: 'image', data: r.image.data, mimeType: r.image.mimeType || 'image/jpeg' });
      result(id, r.isError ? { content: content, isError: true } : { content: content });
    });
  });
  sock.on('error', function (e) {
    finish(function () { errorResult(id, 'The YouCoded app is not reachable (' + (e && e.code ? e.code : 'error') + '). Is the app still open?'); });
  });
  sock.on('close', function () {
    finish(function () { errorResult(id, 'The YouCoded app closed the connection before answering.'); });
  });
}

function handle(msg) {
  if (!msg || typeof msg !== 'object') return;
  var id = msg.id;
  var method = msg.method;
  if (method === 'initialize') {
    var pv = msg.params && msg.params.protocolVersion;
    result(id, {
      protocolVersion: typeof pv === 'string' ? pv : PROTOCOL_FALLBACK,
      capabilities: { tools: {} },
      serverInfo: { name: 'youcoded-browser', version: '1.0.0' },
      instructions: INSTRUCTIONS,
    });
    return;
  }
  if (method === 'notifications/cancelled') {
    // Closing the socket tells the app to abort the step.
    var rid = msg.params && msg.params.requestId;
    var s = inflight[String(rid)];
    if (s) { try { s.destroy(); } catch (e) { /* closed */ } }
    return;
  }
  if (typeof method === 'string' && method.indexOf('notifications/') === 0) return;
  if (method === 'ping') { result(id, {}); return; }
  if (method === 'tools/list') { result(id, { tools: TOOLS }); return; }
  if (method === 'tools/call') { callTool(id, msg.params); return; }
  if (id !== undefined && id !== null) failure(id, -32601, 'Method not found: ' + String(method));
}

var pending = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', function (chunk) {
  pending += chunk;
  var nl;
  while ((nl = pending.indexOf('\n')) >= 0) {
    var line = pending.slice(0, nl).trim();
    pending = pending.slice(nl + 1);
    if (!line) continue;
    var msg;
    try { msg = JSON.parse(line); } catch (e) { process.stderr.write('youcoded-browser: bad JSON from client\n'); continue; }
    handle(msg);
  }
});
process.stdin.on('end', function () { process.exit(0); });
`;

export interface RelayAttachment {
  configPath: string;
  allowedTools: string[];
  serverId: string;
  /** What the config file holds (the run token included: never log it). */
  servers: Record<string, ToolServerConfig>;
  /** Gives one chat its own token (the relay server). Absent = only Claude Code chats can be served. */
  chatTokens?: Pick<BrowserRelayServer, 'issueChatToken' | 'revokeChatToken'>;
}

export interface RelayServerOptions {
  /** Run a Browser tool for a conversation (BrowserClient.callTool). */
  callTool: (sessionId: string, tool: string, args: unknown, opts: { signal: AbortSignal; vision: boolean }) => Promise<RunResult>;
  /** Is this a live Claude Code session of this app? */
  isClaudeSession: (sessionId: string) => boolean;
  log?: (level: 'INFO' | 'WARN' | 'ERROR', msg: string, data?: Record<string, unknown>) => void;
  platform?: NodeJS.Platform;
  /** Test seam: where the Unix socket directory goes. */
  socketDir?: string;
}

/** A short, private socket path (Unix) or a per-process pipe name (Windows). */
export async function relaySocketPath(platform: NodeJS.Platform, socketDir?: string): Promise<string> {
  const tag = randomBytes(4).toString('hex');
  if (platform === 'win32') return `\\\\.\\pipe\\youcoded-browser-${process.pid}-${tag}`;
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const dir = socketDir ?? (process.env.XDG_RUNTIME_DIR ? path.join(process.env.XDG_RUNTIME_DIR, 'youcoded') : path.join('/tmp', `yc-${uid}`));
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.promises.chmod(dir, 0o700);
  const p = path.join(dir, `br-${process.pid}-${tag}.sock`);
  // macOS limits a socket path to 104 bytes (Linux 108).
  if (Buffer.byteLength(p) >= 100) throw new Error(`Browser relay socket path too long: ${p}`);
  return p;
}

function sameToken(given: unknown, expected: string | undefined): boolean {
  if (typeof given !== 'string' || !expected) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export class BrowserRelayServer {
  private server: net.Server | null = null;
  // Servers replaced by ensureListening(): kept open until stop() (see there).
  private retired: net.Server[] = [];
  readonly token = randomBytes(24).toString('hex');
  socketPath = '';
  private readonly chatTokens = new Map<string, string>();

  constructor(private readonly opts: RelayServerOptions) {}

  async start(): Promise<string> {
    const platform = this.opts.platform ?? process.platform;
    this.socketPath = await relaySocketPath(platform, this.opts.socketDir);
    this.server = net.createServer((sock) => this.onConnection(sock));
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.socketPath, () => resolve());
    });
    if (platform !== 'win32') await fs.promises.chmod(this.socketPath, 0o600).catch(() => undefined);
    return this.socketPath;
  }

  /** Re-creates the socket if its file was deleted while the app runs — every
   *  Claude Code session's config points at this one path for the whole run.
   *  The replaced server stays open: closing it would delete the new file
   *  (socket-repair.ts). Called as each session is created (browser-main.ts). */
  async ensureListening(): Promise<void> {
    if (!this.server) return;
    const fresh = await relistenIfDeleted(this.socketPath, () => net.createServer((sock) => this.onConnection(sock)),
      { fileMode: 0o600, platform: this.opts.platform, stillWanted: () => this.server !== null });
    if (!fresh || !this.server) return;
    this.retired.push(this.server);
    this.server = fresh;
    this.opts.log?.('WARN', 'relay socket file was missing (something deleted it) — re-created it', { path: this.socketPath });
  }

  /** A token for ONE chat that has no run token (Antigravity). A chat opened again gets a new one and the old one stops working. */
  issueChatToken(sessionId: string): string {
    const token = randomBytes(24).toString('hex');
    this.chatTokens.set(sessionId, token);
    return token;
  }
  /** The chat closed. WHY the token too: a late close must not end the access of the same chat opened again. */
  revokeChatToken(sessionId: string, token: string): void {
    if (this.chatTokens.get(sessionId) === token) this.chatTokens.delete(sessionId);
  }

  private onConnection(sock: net.Socket): void {
    let buf = '';
    let handled = false;
    const ac = new AbortController();
    const reply = (r: { text: string; isError?: boolean; image?: { data: string; mimeType: string } }) => {
      if (sock.destroyed) return;
      sock.end(JSON.stringify(r) + '\n');
    };
    // The script closes the socket when Claude Code cancels the call (Esc) or
    // exits — abort the step so the worker stops waiting.
    sock.on('close', () => ac.abort());
    sock.on('error', () => ac.abort());
    // WHY: decode across chunks; per-chunk decoding turned a character split between two chunks into garbage.
    sock.setEncoding('utf8');
    sock.on('data', (d: string) => {
      if (handled) return;
      buf += d;
      if (buf.length > MAX_REQUEST_BYTES) { handled = true; reply({ text: 'Request too large.', isError: true }); return; }
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      handled = true;
      let req: { token?: unknown; session?: unknown; tool?: unknown; args?: unknown };
      try { req = JSON.parse(buf.slice(0, nl)); } catch { reply({ text: 'Unreadable request.', isError: true }); return; }
      const sessionId = typeof req.session === 'string' ? req.session : '';
      const ownToken = sameToken(req.token, this.chatTokens.get(sessionId));
      if (!ownToken && !sameToken(req.token, this.token)) { reply({ text: 'Not allowed.', isError: true }); return; }
      if (!sessionId || (!ownToken && !this.opts.isClaudeSession(sessionId))) {
        reply({ text: 'The browser is only available to conversations running in this YouCoded window.', isError: true });
        return;
      }
      const tool = typeof req.tool === 'string' ? req.tool : '';
      void this.opts.callTool(sessionId, tool, req.args, { signal: ac.signal, vision: true }).then(async (r) => {
        let image: { data: string; mimeType: string } | undefined;
        if (r.imagePath) {
          try { image = { data: (await fs.promises.readFile(r.imagePath)).toString('base64'), mimeType: 'image/jpeg' }; } catch { /* reported below */ }
        }
        reply({ text: r.text, ...(r.isError ? { isError: true } : {}), ...(image ? { image } : {}) });
      }, (e) => reply({ text: `The browser tool failed: ${(e as Error).message}`, isError: true }));
    });
  }

  async stop(): Promise<void> {
    const s = this.server;
    this.server = null;
    if (s) await new Promise<void>((r) => s.close(() => r()));
    for (const r of this.retired.splice(0)) r.close();
    if ((this.opts.platform ?? process.platform) !== 'win32' && this.socketPath) await fs.promises.rm(this.socketPath, { force: true }).catch(() => undefined);
  }
}

/** Write the relay script, tool list and config for this app run. Returns what
 *  session-manager attaches to each Claude Code session. Async (startup only). */
export async function deployBrowserRelay(baseDir: string, nodePath: string, socketPath: string, token: string): Promise<RelayAttachment> {
  const root = path.join(baseDir, BROWSER_MCP_DIR);
  // Earlier runs' folders hold dead tokens; clear them (best effort).
  await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
  // WHY a random server id per run (doc-comments precedent): the composed tool
  // names mcp__<id>__Browser* can't be pre-declared by a repository's own
  // .mcp.json to borrow this server's pre-approval.
  const serverId = `youcoded-browser-${randomBytes(4).toString('hex')}`;
  const dir = path.join(root, serverId);
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  // WHY `.cjs`: see claude-code-mcp.ts (a home folder that declares its JavaScript as modules).
  const scriptPath = path.join(dir, 'browser-mcp.cjs');
  const toolsPath = path.join(dir, 'tools.json');
  const configPath = path.join(dir, 'mcp-config.json');
  await fs.promises.writeFile(scriptPath, BROWSER_RELAY_JS, 'utf8');
  await fs.promises.writeFile(toolsPath, JSON.stringify({ tools: browserToolsAsMcp(), instructions: BROWSER_MCP_INSTRUCTIONS }), 'utf8');
  const config = {
    mcpServers: {
      [serverId]: {
        type: 'stdio',
        command: nodePath,
        args: [scriptPath],
        env: { [ENV_SOCKET]: socketPath, [ENV_TOKEN]: token, [ENV_TOOLS]: toolsPath },
      },
    },
  };
  await fs.promises.writeFile(configPath, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 });
  if (os.platform() !== 'win32') await fs.promises.chmod(configPath, 0o600).catch(() => undefined);
  return { configPath, serverId, servers: config.mcpServers, allowedTools: BROWSER_TOOL_NAMES.map((n) => `mcp__${serverId}__${n}`) };
}

// ── this app run's attachment (set once at startup by main.ts) ──────────────

let attachment: RelayAttachment | null = null;

export function setBrowserRelayAttachment(a: RelayAttachment | null): void { attachment = a; }

/** What session-manager attaches to a new Claude Code session, or null when the
 *  relay isn't ready (that session starts without the Browser). */
export function browserRelayAttachment(): RelayAttachment | null { return attachment; }

/** The servers with the Browser's run token replaced by one for this chat alone. Without a way to make one the Browser is left out:
 *  the run token opens every Claude Code chat's Browser and must never leave Claude Code's own config. */
export function withOwnBrowserToken(servers: Record<string, ToolServerConfig>, sessionId: string): { servers: Record<string, ToolServerConfig>; release: () => void } {
  const relay = attachment;
  const browser = relay && servers[relay.serverId];
  if (!relay || !browser) return { servers, release: () => undefined };
  if (!relay.chatTokens) {
    const { [relay.serverId]: _left, ...rest } = servers;
    return { servers: rest, release: () => undefined };
  }
  const { chatTokens } = relay;
  const token = chatTokens.issueChatToken(sessionId);
  return {
    servers: { ...servers, [relay.serverId]: { ...browser, env: { ...browser.env, [ENV_TOKEN]: token } } },
    release: () => chatTokens.revokeChatToken(sessionId, token),
  };
}
