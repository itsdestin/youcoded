#!/usr/bin/env node
// Mesh probe: does the REAL Claude Code resume a transcript that ends the way a moved chat can end (a stopped message stays after a move)? Endings: an unanswered question; a cut-off partial reply (with and without the
// "[Request interrupted" line); a tool call with no result. For each it records: what the real CLI wrote, whether --resume by itself sends a request (answers the old question) or changes the file, and whether
// the next message works and what the model is sent. Offline: bubblewrap with no network, a temp HOME, the local stand-in API, no sign-in.
// Run from desktop/:  node test-conpty/probe-resume-endings.mjs --out <new folder outside /tmp>   (exit 0 = every case resumed and answered the next message)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { startFakeApi } from './fake-anthropic.mjs';

const self = fileURLToPath(import.meta.url), desktop = path.resolve(path.dirname(self), '..'), args = process.argv.slice(2);
const out = path.resolve(args[args.indexOf('--out') + 1]);
const cli = process.env.CLAUDE_CLI || fs.realpathSync(path.join(process.env.HOME, '.local/bin/claude'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!args.includes('--inside')) {
  fs.mkdirSync(out + '/tmp', { recursive: true });
  const r = spawnSync('/usr/bin/bwrap', ['--die-with-parent', '--new-session', '--unshare-net', '--unshare-pid', '--clearenv', '--ro-bind', '/', '/', '--proc', '/proc', '--dev', '/dev', '--bind', out, out, '--bind', out + '/tmp', '/tmp',
    '--setenv', 'HOME', '/tmp', '--setenv', 'PATH', '/usr/bin:/bin', '--setenv', 'CLAUDE_CLI', cli, '--chdir', desktop, process.execPath, self, '--inside', '--out', out], { stdio: 'inherit', timeout: 900_000 });
  process.exit(r.status ?? 1);
}

const pty = (await import('node-pty')).default;
const Q = 'OLD_QUESTION write a very long essay about tunnels';
const results = [];

function session(mode, script) {
  const home = `/tmp/${mode}/home`, config = `${home}/.claude`, project = `/tmp/${mode}/project`;
  for (const p of [config, project]) fs.mkdirSync(p, { recursive: true });
  fs.writeFileSync(`${config}/.claude.json`, JSON.stringify({ hasCompletedOnboarding: true, numStartups: 3, theme: 'dark', projects: { [project]: { hasTrustDialogAccepted: true } } }));
  fs.writeFileSync(`${config}/settings.json`, JSON.stringify({ promptSuggestionEnabled: false }));
  return { home, config, project };
}
function files(config) {
  const found = []; const walk = (p) => { if (!fs.existsSync(p)) return; for (const e of fs.readdirSync(p, { withFileTypes: true })) { const f = path.join(p, e.name); if (e.isDirectory()) walk(f); else if (f.endsWith('.jsonl')) found.push(f); } };
  walk(`${config}/projects`); return found;
}
function start(s, api, extra, log) {
  const child = pty.spawn(cli, ['--model', 'haiku', '--permission-mode', 'default', '--setting-sources', 'user', ...extra], { name: 'xterm-256color', cols: 120, rows: 40, cwd: s.project,
    env: { PATH: '/usr/bin:/bin', HOME: s.home, CLAUDE_CONFIG_DIR: s.config, TMPDIR: '/tmp', LANG: 'C.UTF-8', TERM: 'xterm-256color', ANTHROPIC_BASE_URL: api.url, ANTHROPIC_AUTH_TOKEN: 'dummy-local-token', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } });
  let screen = ''; child.onData((d) => { screen += d; fs.appendFileSync(log, d); });
  const exited = new Promise((r) => child.onExit(r));
  return { child, exited, screen: () => screen, type: async (t) => { child.write(t); await sleep(400); child.write('\r'); }, kill: async () => { try { child.kill('SIGKILL'); } catch { /* gone */ } await Promise.race([exited, sleep(3000)]); } };
}
async function until(label, test, ms = 40_000) { const end = Date.now() + ms; while (Date.now() < end) { if (test()) return true; await sleep(100); } throw new Error('timed out: ' + label); }
const rows = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
/** One short line per transcript row that is part of the conversation chain. */
const shape = (file) => rows(file).filter((r) => r.type === 'user' || r.type === 'assistant').map((r) => { const c = r.message?.content; return `${r.type}${r.isMeta ? '(meta)' : ''}:${typeof c === 'string' ? c.slice(0, 40) : (c ?? []).map((b) => b.type === 'text' ? b.text.slice(0, 40) : b.type).join('+')}${r.type === 'assistant' ? ` [${r.message.stop_reason}]` : ''}`; });
const sent = (messages) => (messages ?? []).map((m) => `${m.role}:${typeof m.content === 'string' ? m.content.slice(0, 60) : m.content.map((b) => b.type === 'text' ? b.text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '<reminder>').slice(0, 60) : b.type + (b.is_error ? '(error)' : '')).join(' | ')}`);

// how each ending is made: the fake model's first turn, extra flags, when to stop, and how
const CASES = [
  { mode: 'unanswered', turn: { delayMs: 60_000, text: 'never' }, ready: (m) => m === 1, stop: 'esc' },
  { mode: 'unanswered-killed', turn: { delayMs: 60_000, text: 'never' }, ready: (m) => m === 1, stop: 'kill' },
  { mode: 'partial', turn: { text: 'PARTIAL_REPLY '.repeat(400), wordMs: 150 }, ready: (m) => m === 1, wait: 3000, stop: 'esc' },
  // the same file with the "[Request interrupted" line and what follows it cut away: a reply cut off with no mark
  { mode: 'partial-no-mark', turn: { text: 'PARTIAL_REPLY '.repeat(400), wordMs: 150 }, ready: (m) => m === 1, wait: 3000, stop: 'esc', cut: (r) => JSON.stringify(r.message ?? '').includes('[Request interrupted') },
  { mode: 'tool-no-result', turn: { text: 'RUNNING_IT ', tools: [{ name: 'Bash', input: { command: 'sleep 120', description: 'wait' } }] }, extra: ['--allowedTools', 'Bash'], ready: (m) => m === 1, wait: 4000, stop: 'kill' },
  { mode: 'tool-waiting-permission', turn: { tools: [{ name: 'Bash', input: { command: 'touch made', description: 'make a file' } }] }, ready: (m) => m === 1, wait: 4000, stop: 'kill' },
];

for (const c of CASES) {
  const dir = `${out}/${c.mode}`; fs.mkdirSync(dir, { recursive: true });
  const s = session(c.mode); const r = { mode: c.mode };
  let api, run;
  try {
    let mains = 0;
    api = await startFakeApi([(body) => { mains++; return c.turn; }]);
    const first = randomUUID();
    run = start(s, api, ['--session-id', first, ...(c.extra ?? [])], `${dir}/first.raw`);
    await sleep(3000); await run.type(Q);
    await until('the question reaches the model', () => c.ready(mains));
    await sleep(c.wait ?? 3000);
    if (c.stop === 'esc') { run.child.write('\x1b'); await sleep(4000); }
    await run.kill(); await api.close();
    const [src] = files(s.config);
    let lines = fs.readFileSync(src, 'utf8').split('\n').filter(Boolean);
    if (c.cut) { const i = lines.findIndex((l) => c.cut(JSON.parse(l))); r.cutAt = i; if (i >= 0) lines = lines.slice(0, i); }
    // what the app does on the new device: the same lines under a session file of their own, then `claude --resume <id>`
    const placed = randomUUID(); const file = path.join(path.dirname(src), `${placed}.jsonl`);
    fs.writeFileSync(file, lines.join('\n') + '\n'); fs.rmSync(src); fs.copyFileSync(file, `${dir}/placed.jsonl`);
    r.placed = shape(file);

    const requests = [];
    api = await startFakeApi(Array(8).fill((body) => { requests.push(body.messages); return { text: `ANSWER_${requests.length}`, wordMs: 0 }; }));
    const before = fs.readFileSync(file);
    run = start(s, api, ['--resume', placed, ...(c.extra ?? [])], `${dir}/resume.raw`);
    await sleep(10_000);   // nothing is typed
    r.requestsBeforeTyping = requests.length;
    if (requests.length) r.sentBeforeTyping = sent(requests[0]);
    r.placedFileChangedBeforeTyping = !fs.existsSync(file) || !fs.readFileSync(file).equals(before);
    r.filesBeforeTyping = files(s.config).map((f) => ({ file: f === file ? 'placed' : 'other', rows: shape(f) }));
    const n = requests.length;
    await run.type('NEXT_MESSAGE');
    await until('the next message is answered', () => requests.length > n && files(s.config).some((f) => fs.readFileSync(f, 'utf8').includes(`ANSWER_${n + 1}`)));
    r.sentWithNext = sent(requests[n]);
    r.placedPrefixKept = files(s.config).some((f) => fs.readFileSync(f).subarray(0, before.length).equals(before));
    r.after = files(s.config).map((f) => ({ file: f === file ? 'placed' : 'other', rows: shape(f) }));
    r.ok = true;
  } catch (e) { r.error = e.stack; r.screen = run?.screen().slice(-1500); }
  finally { await run?.kill(); await api?.close(); }
  results.push(r); fs.writeFileSync(`${dir}/result.json`, JSON.stringify(r, null, 2)); console.log(JSON.stringify(r, null, 1));
}
fs.writeFileSync(`${out}/summary.json`, JSON.stringify(results, null, 2));
process.exit(results.every((r) => r.ok) ? 0 : 1);
