// Claude Code needs a connection's saved key, and the key must not be written into its settings file. So that file
// names a small script, and the script asks this app for the key over a private local socket when it is needed.
// Only the app can decrypt it. The script's two uses are Claude Code's own: a program it starts, and `headersHelper`.
import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import { randomBytes, timingSafeEqual } from 'crypto';
import { relaySocketPathFor } from './mcp-socket-relay';
import { relistenIfDeleted } from './socket-repair';
import { log } from './logger';
import type { ResolvedMcpServer } from './harness/mcp/types';

// Claude Code's own way of starting a program on Windows (`npx` is a .cmd file there); elsewhere it changes nothing.
const planSpawn = (require('cross-spawn') as {
  _parse: (command: string, args: string[], options: { env: NodeJS.ProcessEnv; cwd?: string }) =>
    { command: string; args: string[]; options: { windowsVerbatimArguments?: boolean } };
})._parse;

const MAX_REQUEST_BYTES = 64 * 1024;
// Both names are on the secret-file list (credential-paths.ts): either one gets the saved keys handed out.
const HELPER_FILE = 'youcoded-key-helper.cjs';
const HANDOUT_FILE = 'youcoded-key-handout.json';

/** Run by a plain node that Claude Code starts. No backticks or `${` inside: it is a plain string. */
const HELPER_JS = String.raw`// Hands a saved YouCoded connection key to Claude Code, at the moment it is needed.
'use strict';
var fs = require('fs');
var net = require('net');
var path = require('path');
var cp = require('child_process');

var CLOSED = 'Open YouCoded to use this connection. Its saved key is only handed out while YouCoded is running.';
function fail(message) { process.stderr.write('youcoded: ' + message + '\n'); process.exit(1); }

var run = process.argv[2] === 'run';
var where;
try { where = JSON.parse(fs.readFileSync(path.join(__dirname, '__HANDOUT__'), 'utf8')); } catch (e) { fail(CLOSED); }
var request = { token: where.token, id: run ? process.argv[3] : process.env.CLAUDE_CODE_MCP_SERVER_NAME };
if (run) {
  request.command = process.argv[4];
  request.args = process.argv.slice(5);
  request.cwd = process.cwd();
  request.path = process.env.PATH;
  request.pathExt = process.env.PATHEXT;
}

var answered = false;
var buffer = '';
var socket = net.connect(where.socket);
socket.setEncoding('utf8');
// The app is there but slow (a locked keyring asking for its password): do not tell the user to open it.
socket.setTimeout(8000, function () { fail('YouCoded did not hand over the saved key in time.'); });
socket.on('error', function () { fail(CLOSED); });
socket.on('close', function () { if (!answered) fail(CLOSED); });
socket.on('connect', function () { socket.write(JSON.stringify(request) + '\n'); });
socket.on('data', function (chunk) {
  buffer += chunk;
  var end = buffer.indexOf('\n');
  if (end < 0 || answered) return;
  answered = true;
  var reply;
  try { reply = JSON.parse(buffer.slice(0, end)); } catch (e) { fail('YouCoded sent an unreadable answer.'); }
  socket.destroy();
  if (!reply.ok) fail(reply.error);
  if (!run) { process.stdout.write(JSON.stringify(reply.headers)); return; }
  var child = cp.spawn(reply.spawn.command, reply.spawn.args, {
    stdio: 'inherit',
    env: Object.assign({}, process.env, reply.env),
    windowsVerbatimArguments: reply.spawn.verbatim,
    windowsHide: true,
  });
  child.on('error', function (e) { fail('could not start this connection\'s program: ' + e.message); });
  child.on('exit', function (code) { process.exit(code === null ? 1 : code); });
  ['SIGINT', 'SIGTERM', 'SIGHUP'].forEach(function (signal) { process.on(signal, function () { child.kill(signal); }); });
});
`;

export interface KeyHandout {
  /** Started by Claude Code with node: `run <id> <command> [args…]`, or `headers`. */
  scriptPath: string;
  stop(): Promise<void>;
}

interface KeyHandoutOptions {
  /** A folder under userData, never a synced one. */
  dir: string;
  /** The saved connection with its secrets decrypted. */
  resolve: (id: string) => Promise<ResolvedMcpServer | null>;
}

interface Request { token?: unknown; id?: unknown; command?: unknown; args?: unknown; cwd?: unknown; path?: unknown; pathExt?: unknown }

const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);

export async function startKeyHandout(o: KeyHandoutOptions): Promise<KeyHandout> {
  const token = randomBytes(32).toString('hex');
  const socketPath = await relaySocketPathFor({ socketTag: 'ck', pipeTag: 'keys', label: 'Connection key' }, process.platform);

  const answer = async (r: Request): Promise<Record<string, unknown>> => {
    const given = Buffer.from(text(r.token) ?? '');
    const wanted = Buffer.from(token);
    if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return { ok: false, error: 'YouCoded did not recognise this request.' };
    const server = await o.resolve(text(r.id) ?? '');
    if (!server || server.enabled === false) return { ok: false, error: 'This connection is off or was removed in YouCoded.' };
    if (server.credentialError) return { ok: false, error: server.credentialError };
    if (server.missingSecrets?.length) return { ok: false, error: "This connection's key isn't saved on this computer." };
    const command = text(r.command);
    if (command === undefined) return { ok: true, headers: server.headers ?? {} };
    const args = Array.isArray(r.args) ? r.args.filter((a): a is string => typeof a === 'string') : [];
    const planned = planSpawn(command, args, { env: { PATH: text(r.path), PATHEXT: text(r.pathExt) }, cwd: text(r.cwd) });
    return { ok: true, env: server.env ?? {}, spawn: { command: planned.command, args: planned.args, verbatim: planned.options.windowsVerbatimArguments } };
  };

  const onConnection = (sock: net.Socket): void => {
    let buffer = '';
    sock.setEncoding('utf8');
    sock.on('error', () => sock.destroy());
    sock.on('data', (chunk: string) => {
      buffer += chunk;
      const end = buffer.indexOf('\n');
      if (end < 0) { if (buffer.length > MAX_REQUEST_BYTES) sock.destroy(); return; }
      const line = buffer.slice(0, end);
      sock.removeAllListeners('data');
      void Promise.resolve()
        .then(() => answer(JSON.parse(line) as Request))
        .catch((e) => {
          // The message only: a request carries the token.
          log('WARN', 'connection-keys', 'could not answer a key request', { error: e instanceof Error ? e.message : String(e) });
          return { ok: false, error: 'YouCoded could not read this connection.' };
        })
        .then((reply) => sock.end(JSON.stringify(reply) + '\n'));
    });
  };

  let server = net.createServer(onConnection);
  await new Promise<void>((done, failed) => { server.once('error', failed); server.listen(socketPath, () => done()); });
  server.on('error', (e) => log('WARN', 'connection-keys', 'socket server error', { error: String(e) }));
  server.unref();
  if (process.platform !== 'win32') await fs.promises.chmod(socketPath, 0o600);

  await fs.promises.mkdir(o.dir, { recursive: true, mode: 0o700 });
  // `.cjs`: a parent package.json with "type": "module" would otherwise break `require`.
  const scriptPath = path.join(o.dir, HELPER_FILE);
  await fs.promises.writeFile(scriptPath, HELPER_JS.replace('__HANDOUT__', HANDOUT_FILE), 'utf8');
  const handoutPath = path.join(o.dir, HANDOUT_FILE);
  await fs.promises.writeFile(handoutPath, JSON.stringify({ socket: socketPath, token }), { encoding: 'utf8', mode: 0o600 });
  // writeFile's mode only applies to a new file.
  if (process.platform !== 'win32') await fs.promises.chmod(handoutPath, 0o600);

  // Temp cleaners delete sockets under a running app (socket-repair.ts).
  const repair = setInterval(() => {
    void relistenIfDeleted(socketPath, () => net.createServer(onConnection), { fileMode: 0o600 })
      .then((fresh) => { if (fresh) { fresh.unref(); server = fresh; } });
  }, 60_000);
  repair.unref();

  return {
    scriptPath,
    stop: async () => {
      clearInterval(repair);
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}
