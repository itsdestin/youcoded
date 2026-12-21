// The ONE relay every "app tools for Claude Code" server is built on (card 267 task 5, design §12): the Browser's relay and the media
// relay. Claude Code only learns tools through MCP, so each relay is (1) a dependency-free stdio MCP script Claude Code spawns per
// session and (2) a small private socket server in main that the script forwards each tool call to.
//
// WHY extracted from claude-code-browser-mcp.ts (it used to hold all of this): the media relay needs the identical script, socket,
// token, ensureListening and deploy code; a third hand-copy would drift from the Browser's (review 1, item 12). The Browser keeps its
// exports and behaviour; only what differs (names, env prefix, wording, how a call is run) is a parameter here.
//
// Identity: every request carries the app's run token (a secret in the 0600 config, never on argv), the desktop session id Claude Code
// inherited (CLAUDE_DESKTOP_SESSION_ID, set by pty-worker.js) and, when Claude Code sends it, the id of the tool call
// (`_meta["claudecode/toolUseId"]`, verified 2026-12-13 against CLI 2.1.346; see docs/cc-dependencies.md). The token compare is
// constant-time. Socket: Unix -> a private 0700 directory ($XDG_RUNTIME_DIR/youcoded or /tmp/yc-<uid>), short enough for macOS's
// 104-byte limit; Windows -> a per-process named pipe.
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { randomBytes, timingSafeEqual } from 'crypto';
import { relistenIfDeleted } from './socket-repair';
import type { ToolServerConfig } from './agy/tool-files';

/** Requests larger than this are refused (args are small; images flow the other way). */
const MAX_REQUEST_BYTES = 256 * 1024;

export interface RelayScriptConfig {
  /** Prefix of the three env names the script reads: `<P>_SOCKET`, `<P>_TOKEN`, `<P>_TOOLS`. */
  envPrefix: string;
  /** MCP serverInfo.name, also the diagnostics prefix on stderr. */
  serverName: string;
  /** First line of the script's header comment. */
  header: string;
  /** Text of the error result when the script runs outside the app (no socket/token/session). */
  unavailableText: string;
}

/** Builds the stdio script. Returned as text and written once per app run by deployRelay. No backticks or `${` inside: it is a plain string. */
export function buildRelayScript(c: RelayScriptConfig): string {
  const js = String.raw`// __HEADER__ Dependency-free:
// a plain node process Claude Code spawns, with nothing beside it but the
// tools.json the app wrote. It relays each tool call to the YouCoded app over a
// private local socket; the app runs the tool and answers.
// stdout carries MCP protocol messages ONLY; diagnostics go to stderr.
'use strict';
var fs = require('fs');
var net = require('net');

var PROTOCOL_FALLBACK = '2025-06-18';
var SOCKET = process.env.__P___SOCKET || '';
var TOKEN = process.env.__P___TOKEN || '';
var SESSION = process.env.CLAUDE_DESKTOP_SESSION_ID || '';
var TOOLS = [];
var INSTRUCTIONS = '';
try {
  var spec = JSON.parse(fs.readFileSync(process.env.__P___TOOLS || '', 'utf8'));
  TOOLS = spec.tools || [];
  INSTRUCTIONS = spec.instructions || '';
} catch (e) {
  process.stderr.write('__NAME__: could not read the tool list: ' + (e && e.message) + '\n');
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
    errorResult(id, '__UNAVAILABLE__');
    return;
  }
  // WHY: Claude Code names the tool call it is making in _meta; main checks that call is open in the chat's transcript.
  var meta = params && params._meta;
  var toolUseId = meta && typeof meta['claudecode/toolUseId'] === 'string' ? meta['claudecode/toolUseId'] : undefined;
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
    sock.write(JSON.stringify({ token: TOKEN, session: SESSION, tool: name, toolUseId: toolUseId, args: params.arguments === undefined ? {} : params.arguments }) + '\n');
  });
  // WHY: decode across chunks; per-chunk decoding turned a character split between two chunks into garbage (master fix a036f378e, applied to the shared relay).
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
      serverInfo: { name: '__NAME__', version: '1.0.0' },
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
    try { msg = JSON.parse(line); } catch (e) { process.stderr.write('__NAME__: bad JSON from client\n'); continue; }
    handle(msg);
  }
});
process.stdin.on('end', function () { process.exit(0); });
`;
  return js.split('__HEADER__').join(c.header).split('__P__').join(c.envPrefix).split('__NAME__').join(c.serverName).split('__UNAVAILABLE__').join(c.unavailableText.replace(/\\/g, '\\\\').replace(/'/g, "\\'"));
}

export interface RelayAttachment {
  configPath: string;
  allowedTools: string[];
  serverId: string;
  /** What the config file holds (the run token included: never log it). */
  servers: Record<string, ToolServerConfig>;
  /** Gives one chat its own token (the relay server). Absent = only Claude Code chats can be served. */
  chatTokens?: Pick<RelayCore, 'issueChatToken' | 'revokeChatToken'>;
}

export interface RelayReply { text: string; isError?: boolean; image?: { data: string; mimeType: string } }
interface RelayCall { sessionId: string; tool: string; args: unknown; /** Claude Code's id for this very tool call, if it sent one. */ toolUseId?: string; signal: AbortSignal }

export interface RelayCoreOptions {
  /** Runs one call. Reject = the "failed" text below. */
  handle: (call: RelayCall) => Promise<RelayReply>;
  /** Is this a live Claude Code session of this app? */
  isClaudeSession: (sessionId: string) => boolean;
  /** What a caller outside a Claude Code conversation is told. */
  refusedSessionText: string;
  /** Text for a call whose handler threw. */
  failedText: (message: string) => string;
  /** Names the socket: Unix `<socketTag>-<pid>-<rand>.sock`, Windows pipe `youcoded-<pipeTag>-<pid>-<rand>`. */
  socketTag: string;
  pipeTag: string;
  /** Used in the "path too long" error. */
  label: string;
  log?: (level: 'INFO' | 'WARN' | 'ERROR', msg: string, data?: Record<string, unknown>) => void;
  platform?: NodeJS.Platform;
  /** Test seam: where the Unix socket directory goes. */
  socketDir?: string;
}

/**
 * Removes relay socket files left by app runs that no longer exist (a crash skips stop()). Best effort and async; only files named like ours
 * (`br-`/`md-<pid>-<hex>.sock`) whose pid is gone are touched. WHY: they pile up in the runtime folder otherwise.
 */
async function sweepDeadSockets(dir: string): Promise<void> {
  try {
    for (const f of await fs.promises.readdir(dir)) {
      const m = /^(?:br|md)-(\d+)-[0-9a-f]+\.sock$/.exec(f);
      if (!m) continue;
      const pid = Number(m[1]);
      if (pid === process.pid) continue;
      let alive = true;
      try { process.kill(pid, 0); } catch (e) { alive = (e as NodeJS.ErrnoException).code === 'EPERM'; }
      if (!alive) await fs.promises.rm(path.join(dir, f), { force: true }).catch(() => undefined); // benign: sweeping stale sockets is housekeeping; a leftover file is harmless
    }
  } catch { /* best effort */ } // benign: sweeping stale sockets is housekeeping
}

/** A short, private socket path (Unix) or a per-process pipe name (Windows). */
export async function relaySocketPathFor(o: { socketTag: string; pipeTag: string; label: string }, platform: NodeJS.Platform, socketDir?: string): Promise<string> {
  const tag = randomBytes(4).toString('hex');
  if (platform === 'win32') return `\\\\.\\pipe\\youcoded-${o.pipeTag}-${process.pid}-${tag}`;
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const dir = socketDir ?? (process.env.XDG_RUNTIME_DIR ? path.join(process.env.XDG_RUNTIME_DIR, 'youcoded') : path.join('/tmp', `yc-${uid}`));
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  await fs.promises.chmod(dir, 0o700);
  await sweepDeadSockets(dir);
  const p = path.join(dir, `${o.socketTag}-${process.pid}-${tag}.sock`);
  // macOS limits a socket path to 104 bytes (Linux 108).
  if (Buffer.byteLength(p) >= 100) throw new Error(`${o.label} relay socket path too long: ${p}`);
  return p;
}

function sameToken(given: unknown, expected: string | undefined): boolean {
  if (typeof given !== 'string' || !expected) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

export class RelayCore {
  private server: net.Server | null = null;
  // Servers replaced by ensureListening(): kept open until stop() (socket-repair.ts).
  private retired: net.Server[] = [];
  readonly token = randomBytes(24).toString('hex');
  socketPath = '';
  private readonly chatTokens = new Map<string, string>();

  constructor(protected readonly opts: RelayCoreOptions) {}

  async start(): Promise<string> {
    const platform = this.opts.platform ?? process.platform;
    this.socketPath = await relaySocketPathFor(this.opts, platform, this.opts.socketDir);
    this.server = net.createServer((sock) => this.onConnection(sock));
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(this.socketPath, () => resolve());
    });
    if (platform !== 'win32') await fs.promises.chmod(this.socketPath, 0o600).catch(() => undefined); // benign: tightening the socket mode is best effort; the random token is the real lock
    return this.socketPath;
  }

  /** Re-creates the socket if its file was deleted while the app runs — every Claude Code session's config points at this one path for
   *  the whole run. The replaced server stays open: closing it would delete the new file (socket-repair.ts). Called as each session starts. */
  async ensureListening(): Promise<void> {
    if (!this.server) return;
    const fresh = await relistenIfDeleted(this.socketPath, () => net.createServer((sock) => this.onConnection(sock)),
      { fileMode: 0o600, platform: this.opts.platform, stillWanted: () => this.server !== null });
    if (!fresh || !this.server) return;
    this.retired.push(this.server);
    this.server = fresh;
    this.opts.log?.('WARN', 'relay socket file was missing (something deleted it) — re-created it', { path: this.socketPath });
  }

  /** A token for ONE chat that has no run token (Antigravity). A chat opened again gets a new one and the old one stops working.
   *  WHY only the Browser uses it: a relay that never issues one (media) still serves Claude Code chats alone. */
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
    const reply = (r: RelayReply) => {
      if (sock.destroyed) return;
      sock.end(JSON.stringify(r) + '\n');
    };
    // The script closes the socket when Claude Code cancels the call (Esc) or exits — abort the step so the worker stops waiting.
    sock.on('close', () => ac.abort());
    sock.on('error', () => ac.abort());
    // WHY: same chunk-boundary fix as the script side above.
    sock.setEncoding('utf8');
    sock.on('data', (d: string) => {
      if (handled) return;
      buf += d;
      if (buf.length > MAX_REQUEST_BYTES) { handled = true; reply({ text: 'Request too large.', isError: true }); return; }
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      handled = true;
      let req: { token?: unknown; session?: unknown; tool?: unknown; toolUseId?: unknown; args?: unknown };
      try { req = JSON.parse(buf.slice(0, nl)); } catch { reply({ text: 'Unreadable request.', isError: true }); return; }
      const sessionId = typeof req.session === 'string' ? req.session : '';
      const ownToken = sameToken(req.token, this.chatTokens.get(sessionId));
      if (!ownToken && !sameToken(req.token, this.token)) { reply({ text: 'Not allowed.', isError: true }); return; }
      if (!sessionId || (!ownToken && !this.opts.isClaudeSession(sessionId))) { reply({ text: this.opts.refusedSessionText, isError: true }); return; }
      const call: RelayCall = {
        sessionId, tool: typeof req.tool === 'string' ? req.tool : '', args: req.args, signal: ac.signal,
        ...(typeof req.toolUseId === 'string' && req.toolUseId ? { toolUseId: req.toolUseId } : {}),
      };
      void this.opts.handle(call).then(reply, (e) => reply({ text: this.opts.failedText((e as Error).message), isError: true }));
    });
  }

  async stop(): Promise<void> {
    const s = this.server;
    this.server = null;
    if (s) await new Promise<void>((r) => s.close(() => r()));
    for (const r of this.retired.splice(0)) r.close();
    if ((this.opts.platform ?? process.platform) !== 'win32' && this.socketPath) await fs.promises.rm(this.socketPath, { force: true }).catch(() => undefined); // benign: removing the socket file at shutdown; it may already be gone
  }
}

export interface DeployRelayOptions {
  baseDir: string;
  /** Folder under baseDir that holds this relay's per-run folders; cleared at each deploy (earlier runs hold dead tokens). */
  dirName: string;
  /** Server ids are `<idPrefix>-<8 hex>`: random per run so a repository's own .mcp.json cannot pre-declare the composed tool names. */
  idPrefix: string;
  /** End it in `.cjs` (see claude-code-mcp.ts: a home folder that declares its JavaScript as modules). */
  scriptName: string;
  script: string;
  envPrefix: string;
  nodePath: string;
  socketPath: string;
  token: string;
  tools: Array<{ name: string; description: string; inputSchema: Record<string, unknown> }>;
  instructions: string;
  /**
   * Claude Code's own per-server limit on one tool call, in ms (the `timeout` key of the server's config entry; verified 2026-12-13).
   * WHY optional: left out, Claude Code's own default applies (the Browser's choice, unchanged).
   */
  toolTimeoutMs?: number;
}

/** Write the relay script, tool list and config for this app run. Async (startup only: the session-start path may not block on files). */
export async function deployRelay(o: DeployRelayOptions): Promise<RelayAttachment> {
  const root = path.join(o.baseDir, o.dirName);
  await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined); // benign: removing an old deploy folder; leftovers are swept next start
  const serverId = `${o.idPrefix}-${randomBytes(4).toString('hex')}`;
  const dir = path.join(root, serverId);
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  const scriptPath = path.join(dir, o.scriptName);
  const toolsPath = path.join(dir, 'tools.json');
  const configPath = path.join(dir, 'mcp-config.json');
  await fs.promises.writeFile(scriptPath, o.script, 'utf8');
  await fs.promises.writeFile(toolsPath, JSON.stringify({ tools: o.tools, instructions: o.instructions }), 'utf8');
  const config = {
    mcpServers: {
      [serverId]: {
        type: 'stdio',
        command: o.nodePath,
        args: [scriptPath],
        env: { [`${o.envPrefix}_SOCKET`]: o.socketPath, [`${o.envPrefix}_TOKEN`]: o.token, [`${o.envPrefix}_TOOLS`]: toolsPath },
        ...(o.toolTimeoutMs ? { timeout: o.toolTimeoutMs } : {}),
      },
    },
  };
  await fs.promises.writeFile(configPath, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 });
  if (os.platform() !== 'win32') await fs.promises.chmod(configPath, 0o600).catch(() => undefined); // benign: tightening the config file mode is best effort; it holds no secret
  return { configPath, serverId, servers: config.mcpServers, allowedTools: o.tools.map((t) => `mcp__${serverId}__${t.name}`) };
}
