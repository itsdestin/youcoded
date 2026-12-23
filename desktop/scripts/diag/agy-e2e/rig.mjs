// The real backend (every handler, the Antigravity manager, host and store, YouCoded's tool servers) with the real `agy`, no window.
// WHY the headless backend: it is the same code a window talks to (headless-boot.ts), and its socket carries the same requests and
// pushes a screen gets. What it cannot show is the window itself and the built-in Browser; those need `scripts/run-dev.sh`.
import { spawn, execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { WebSocket } from 'ws';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(HERE, '../../..');
const REAL_HOME = os.userInfo().homedir;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** The one thing this must never do is create the person's own Antigravity folder. Called before, during and after. */
export function assertRealHomeUntouched() {
  if (fs.existsSync(path.join(REAL_HOME, '.gemini'))) throw new Error(`STOP: ${REAL_HOME}/.gemini exists. Either something here created it, or this computer uses Antigravity itself; look before going on.`);
}

const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

/** A folder to put first on PATH: `agy` (recorded), and a browser opener that only writes down that it was asked (no sign-in page can open). */
export function makeBin(dir, realAgy, recordings) {
  fs.mkdirSync(dir, { recursive: true }); fs.mkdirSync(recordings, { recursive: true });
  const put = (name, text) => fs.writeFileSync(path.join(dir, name), text, { mode: 0o755 });
  put('agy', `#!/bin/sh\nexec ${q(process.execPath)} ${q(path.join(HERE, 'record.mjs'))} ${q(realAgy)} ${q(recordings)} "$@"\n`);
  for (const name of ['xdg-open', 'sensible-browser']) put(name, `#!/bin/sh\necho "$(date -Is) $*" >> ${q(path.join(recordings, 'browser-opened.log'))}\n`);
  return dir;
}

/** The environment of a private copy: its own home, the real desktop bus (agy's sign-in lives in the desktop keyring), no other login. */
export function privateEnv(home, bin) {
  if (path.resolve(home) === REAL_HOME) throw new Error('refusing to use the real home');
  const keep = {};
  for (const k of ['LANG', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR']) if (process.env[k]) keep[k] = process.env[k];
  return { ...keep, HOME: home, PATH: `${bin}:${path.dirname(process.execPath)}:/usr/bin:/bin`, BROWSER: path.join(bin, 'xdg-open'), XDG_CONFIG_HOME: `${home}/.config`, XDG_DATA_HOME: `${home}/.local/share`,
    XDG_CACHE_HOME: `${home}/.cache`, XDG_STATE_HOME: `${home}/.local/state`, GH_CONFIG_DIR: `${home}/.config/gh`, GH_TOKEN: 'isolated-decoy-token', DISABLE_AUTOUPDATER: '1', YOUCODED_NO_ANALYTICS: '1' };
}

/** The person's yes to the reporter plugin, as its notice would save it. Without it sub-agents show no steps. */
export function acceptReporter(home) {
  const file = path.join(home, '.youcoded', 'agy-reporter.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let was = {}; try { was = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* benign: first run */ }
  fs.writeFileSync(file, JSON.stringify({ ...was, accepted: true }));
}

/** Percent left of every limit, by window id ("gemini-5h", …). A local agy command; it costs no quota. */
export function usageLeft(agy, home) {
  return new Promise((resolve, reject) => execFile(agy, ['usage', '--json'], { env: privateEnv(home, path.dirname(agy)), cwd: os.tmpdir(), timeout: 60_000 }, (error, stdout) => {
    try { resolve(Object.fromEntries(JSON.parse(stdout).command.data.groups.flatMap((g) => g.buckets).map((b) => [b.id, Math.round(b.remaining_fraction * 10000) / 100]))); } catch (e) { reject(error ?? e); }
  }));
}

const freePort = () => new Promise((resolve) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

/** The app's chat state, bundled once from its own source (draw.ts). */
export async function loadDraw(outDir) {
  const { build } = await import('rolldown');
  const file = path.join(outDir, 'draw.bundle.mjs');
  await build({ input: path.join(HERE, 'draw.ts'), platform: 'node', logLevel: 'silent', output: { file, format: 'esm', codeSplitting: false } });
  return import(`${pathToFileURL(file).href}?${Date.now()}`);
}

export class Backend {
  pushes = []; waiters = new Set(); pending = new Map(); nextId = 1; askRules = new Map(); asked = [];

  static async start({ home, bin, userData, logFile }) {
    if (!fs.existsSync(path.join(DESKTOP, 'dist/main/headless/headless-main.js'))) throw new Error('build the backend first: npm run build:main');
    const self = new Backend();
    const port = await freePort(); const token = randomBytes(32).toString('hex');
    const log = fs.openSync(logFile, 'a');
    self.child = spawn(process.execPath, [path.join(DESKTOP, 'dist/main/headless/headless-main.js')], {
      cwd: DESKTOP, stdio: ['ignore', 'pipe', log], env: { ...privateEnv(home, bin), YOUCODED_HEADLESS_PORT: String(port), YOUCODED_HEADLESS_TOKEN: token, YOUCODED_USER_DATA: userData, YOUCODED_SECRET_KEY: randomBytes(32).toString('base64'), YOUCODED_COMPILE_CACHE: '0' },
    });
    self.exited = new Promise((r) => self.child.once('exit', r));
    await new Promise((resolve, reject) => {
      self.child.stdout.on('data', (d) => { fs.writeSync(log, d); if (String(d).includes('YOUCODED_HEADLESS_READY')) resolve(); });
      self.child.once('exit', (c) => reject(new Error(`the backend ended while starting (${c}); see ${logFile}`)));
    });
    self.ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise((resolve, reject) => { self.ws.once('open', resolve); self.ws.once('error', reject); });
    const signedIn = new Promise((resolve, reject) => {
      self.ws.on('message', (raw) => {
        const m = JSON.parse(String(raw));
        if (m.type === 'auth:ok') return resolve(); if (m.type === 'auth:failed') return reject(new Error(m.reason));
        if (m.id && self.pending.has(m.id)) { self.pending.get(m.id)(m); self.pending.delete(m.id); return; }
        self.take(m);
      });
    });
    self.ws.send(JSON.stringify({ type: 'auth', token })); await signedIn;
    self.ws.send(JSON.stringify({ type: 'client:ready', payload: { protocolVersion: 2 } }));
    return self;
  }

  take(m) {
    const push = { at: Date.now(), type: m.type, payload: m.payload };
    this.pushes.push(push);
    if (m.type === 'hook:event' && m.payload?.type === 'PermissionRequest') {
      this.asked.push(m.payload);
      const answer = this.askRules.get(m.payload.sessionId)?.(m.payload);
      if (answer) this.answer(m.payload, answer);
    }
    for (const w of this.waiters) w();
  }

  /** One request, as a screen makes it. A refusal rejects with the app's own message. */
  call(type, payload, ms = 180_000) {
    const id = `e2e-${this.nextId++}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${type}: no answer in ${ms} ms`)); }, ms);
      this.pending.set(id, (m) => { clearTimeout(timer); const p = m.payload; if (m.error || (p && typeof p === 'object' && typeof p.error === 'string' && Object.keys(p).length <= 2)) reject(new Error(m.error ?? p.error)); else resolve(p); });
      this.ws.send(JSON.stringify({ type, id, payload }));
    });
  }
  fire(type, payload) { this.ws.send(JSON.stringify({ type, payload })); }

  /** Wait until `seen` answers something. Every wait in a scenario is on what a screen received, never on a guessed time. */
  until(seen, what, ms = 240_000) {
    return new Promise((resolve, reject) => {
      const look = () => { const v = seen(); if (v) { clearTimeout(timer); this.waiters.delete(look); resolve(v); } };
      const timer = setTimeout(() => { this.waiters.delete(look); reject(new Error(`waited ${ms / 1000} s for: ${what}`)); }, ms);
      this.waiters.add(look); look();
    });
  }
  /** answer: {behavior:'allow'|'deny', updatedInput?} */
  answer(ask, decision) { return this.call('permission:respond', { requestId: ask.payload._requestId, decision: { decision } }); }

  async open(cwd, { model = 'gemini-4-hydrogen', resume, onAsk = () => ({ behavior: 'allow' }) } = {}) {
    const info = await this.call('session:create', { name: 'e2e', cwd, skipPermissions: false, provider: 'antigravity', model, ...(resume ? { resumeSessionId: resume } : {}) });
    this.askRules.set(info.id, onAsk);
    const opened = await this.call('session:open', { sessionId: info.id });
    return new Chat(this, info, opened);
  }
  async stop() { this.ws?.close(); if (this.child.exitCode === null) { this.child.kill('SIGTERM'); const late = setTimeout(() => this.child.kill('SIGKILL'), 10_000); await this.exited; clearTimeout(late); } }
}

const ENDS = new Set(['turn-complete', 'user-interrupt', 'session-error']);
export class Chat {
  constructor(backend, info, opened) { this.b = backend; this.info = info; this.id = info.id; this.opened = opened; this.from = 0; }
  events(from = 0) { return this.b.pushes.slice(from).filter((p) => p.type === 'transcript:event' && p.payload.sessionId === this.id).map((p) => p.payload); }
  asks() { return this.b.asked.filter((a) => a.sessionId === this.id); }
  send(text, attachments) { this.from = this.b.pushes.length; return this.b.call('native:send', { sessionId: this.id, text, ...(attachments ? { attachments } : {}) }).catch((e) => ({ status: 'threw', message: e.message })); }
  ended(ms) { const from = this.from; return this.b.until(() => this.events(from).find((e) => ENDS.has(e.type)), 'the turn to end', ms); }
  async say(text, attachments, ms) { const sent = await this.send(text, attachments); if (sent.status !== 'sent') return { sent }; return { sent, end: await this.ended(ms) }; }
  seen(type, test = () => true, ms) { const from = this.from; return this.b.until(() => this.events(from).find((e) => e.type === type && test(e.data)), type, ms); }
  stop() { this.b.fire('native:interrupt', { sessionId: this.id }); }
  compact(focus) { this.from = this.b.pushes.length; return this.b.call('native:compact', { sessionId: this.id, ...(focus ? { focus } : {}) }); }
  clear() { this.from = this.b.pushes.length; return this.b.call('native:clear', { sessionId: this.id }); }
  close() { return this.b.call('session:destroy', { sessionId: this.id }); }
}
