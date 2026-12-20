// A fake `agy acp`: replays a recorded session (tests/fixtures/agy-acp/*.jsonl, real traffic from agy 1.5.30, and
// tests/fixtures/agy/*.jsonl, from 1.5.32; to replay one of those through the real client, host and translator use agy-replay.ts)
// over stdio, so the client and translator are tested against what Antigravity actually said without running it.
//
// Replay rules (deterministic, no timers):
//  - walk the recording in order. An `in` entry (agent -> client) is written out as soon as the walk reaches it.
//  - an `out` entry (client -> agent) is a gate: the walk waits until the client sends the matching message
//    (same method for a request or notification, and the same option for set_config_option; same id for a response to
//    an agent request, whether it is a permission ask or an elicitation).
//  - a response's id is rewritten to the id the client actually used for the matching request.
// Env: AGY_FAKE_STDERR=<n> writes n bytes to stderr at start; AGY_FAKE_ENV_DUMP=<file> dumps its environment; AGY_FAKE_LOG=<file> appends every line the client sent; AGY_FAKE_CRASH_AFTER=<n> exits(137) after writing n
// `in` entries; AGY_FAKE_CONFIG=1 makes the fake answer session/set_config_option ITSELF (not from the recording), with agy's measured per-family level lists (see liveConfig below); AGY_FAKE_GRANDCHILD / AGY_FAKE_IGNORE_STDIN_END: see below; AGY_FAKE_INJECT=<json array of {after:n, line:string}> writes extra raw lines after n `in` entries.
// AGY_FAKE_REPLAY=1 (agy-replay.ts sets it): a request the recording has no place for is answered with an error that says so, instead of
// waiting for ever; and a `fake/finish` notification is answered with `fake/finished {waitingFor}`, sent after everything replayed so far,
// so a test knows the whole recording went through without a sleep. AGY_FAKE_STOP_BEFORE=<method>: end the recording at that client request.
import fs from 'node:fs';
import { spawn } from 'node:child_process';

const [, , fixture] = process.argv;
let entries = fs.readFileSync(fixture, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const replay = !!process.env.AGY_FAKE_REPLAY;
const stopAt = process.env.AGY_FAKE_STOP_BEFORE ? entries.findIndex((e) => e.dir === 'out' && e.msg.method === process.env.AGY_FAKE_STOP_BEFORE) : -1;
if (stopAt >= 0) entries = entries.slice(0, stopAt);
const log = process.env.AGY_FAKE_LOG;
const crashAfter = process.env.AGY_FAKE_CRASH_AFTER ? Number(process.env.AGY_FAKE_CRASH_AFTER) : null;
const inject = process.env.AGY_FAKE_INJECT ? JSON.parse(process.env.AGY_FAKE_INJECT) : [];

// AGY_FAKE_ENV_DUMP=<file>: write the environment this process was started with, so a test can see what the client passed down.
if (process.env.AGY_FAKE_ENV_DUMP) fs.writeFileSync(process.env.AGY_FAKE_ENV_DUMP, JSON.stringify(process.env));

// AGY_FAKE_GRANDCHILD=<file>: start a long-lived child (what agy's own tool process is) and write its pid to <file> once it runs.
// AGY_FAKE_IGNORE_STDIN_END=1: do not exit when stdin closes (a wedged agy), so close() has to escalate to a kill.
// WHY the guards below: a test worker that dies hard (timeout kill, crash, Ctrl-C) never runs its cleanup. Before this, the
// grandchild below was an endless `setInterval` that nothing ever stopped once the fake was SIGKILLed (reproduced 2026-12-20:
// it stayed alive for good), and a fake with AGY_FAKE_IGNORE_STDIN_END lived on for ever. Leftovers piled up and, on a loaded
// machine, many of them together used several CPU cores.
if (process.env.AGY_FAKE_GRANDCHILD) {
  // The grandchild watches its own parent (the fake) and exits when it changes (the fake died, even by SIGKILL).
  const grand = spawn(process.execPath, ['-e', 'const p = process.ppid; setInterval(() => { if (process.ppid !== p) process.exit(0); }, 500)'], { stdio: 'ignore' });
  fs.writeFileSync(process.env.AGY_FAKE_GRANDCHILD, String(grand.pid));
  // A normal exit of the fake takes the grandchild with it (the SIGKILL case is the watcher above).
  process.on('exit', () => { try { grand.kill('SIGKILL'); } catch { /* already gone */ } });
}

// The fake itself exits when whoever started it is gone (parent pid changes), even when stdin-end is deliberately ignored.
// Ref'd (keeps the process alive) only in the deliberately wedged mode, so that mode still behaves as a stuck agy until close() kills it.
const parentAtStart = process.ppid;
const orphanWatch = setInterval(() => { if (process.ppid !== parentAtStart) process.exit(0); }, 500);
if (!process.env.AGY_FAKE_IGNORE_STDIN_END) orphanWatch.unref();

if (process.env.AGY_FAKE_STDERR) process.stderr.write('x'.repeat(Number(process.env.AGY_FAKE_STDERR)));

let at = 0;
let written = 0;
const idMap = new Map();

function emit(line) { process.stdout.write(`${line}\n`); }

function pump() {
  for (;;) {
    for (const extra of inject.filter((x) => x.after === written && !x.done)) { extra.done = true; emit(extra.line); }
    // WHY a write callback: exit only after the bytes are flushed, so a test sees exactly the lines written before the crash.
    if (crashAfter !== null && written >= crashAfter) { process.stdout.write('', () => process.exit(137)); return; }
    const entry = entries[at];
    // WHY 'exit' is skipped like stderr: it is the recorder's note that the process ended, not a line agy sent.
    if (!entry || entry.dir === 'err' || entry.dir === 'exit') { if (entry) { at += 1; continue; } return; }
    if (entry.dir === 'out') return; // gate: wait for the client
    const msg = entry.msg;
    if (msg.id !== undefined && msg.method === undefined && idMap.has(msg.id)) msg.id = idMap.get(msg.id);
    emit(JSON.stringify(msg));
    written += 1;
    at += 1;
  }
}

function matches(expected, got) {
  // The 1.5.30 recordings chose the model with `session/set_model`; the app sets the `model` option instead, so that gate takes it.
  if (expected.method === 'session/set_model') return got.method === 'session/set_config_option' && got.params?.configId === 'model';
  if (expected.method !== undefined) return got.method === expected.method && expected.params?.configId === got.params?.configId;
  return got.method === undefined && got.id === expected.id; // a response to something the agent asked
}

// WHY a backlog: a client message can arrive before the replay reaches its gate (the agent has not yet written the
// ask it answers). It waits instead of being dropped, so tests need no sleeps to order their sends.
const backlog = [];
function drain() {
  for (;;) {
    const entry = entries[at];
    if (!entry || entry.dir !== 'out') return;
    const k = backlog.findIndex((got) => matches(entry.msg, got));
    if (k < 0) return;
    const [got] = backlog.splice(k, 1);
    if (entry.msg.method !== undefined && entry.msg.id !== undefined) idMap.set(entry.msg.id, got.id);
    at += 1;
    pump();
  }
}

// AGY_FAKE_CONFIG=1: a stateful config server. Measured against the real agy (2026-12-14): `model` lists FAMILIES and `thought_level` lists the
// CURRENT family's levels (neon/hydrogen: low..xhigh; carbon: low, medium, high and a reset to high; the orchestrators: no thought_level at all).
// A rejected value answers a JSON-RPC error with a real-looking message. Each accepted set also pushes a config_option_update, like agy.
const FAMILIES = [
  ['gemini-4-neon', 'Gemini 4 Neon', ['low', 'medium', 'high', 'xhigh']], ['gemini-4-carbon', 'Gemini 4 Carbon', ['low', 'medium', 'high']],
  ['gemini-4-hydrogen', 'Gemini 4 Hydrogen', ['low', 'medium', 'high', 'xhigh']], ['gemini-pro-orchestrator-neon', 'Orchestrator (Neon)', []],
  ['gemini-pro-orchestrator', 'Orchestrator (Carbon)', []], ['gemini-pro-orchestrator-argon', 'Orchestrator (Argon)', []],
  ['claude-opus-5-5', 'Claude Opus 5.5', ['low', 'medium', 'high']], ['claude-sonnet-5-5', 'Claude Sonnet 5.5', ['low', 'medium', 'high']],
];
const LEVEL_NAMES = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra' };
// Names and descriptions as agy 1.5.32 reports them (2026-12-16). A new process, and so a resumed chat, is always in Default (recorded).
const MODES = [
  { value: 'default', name: 'Default', description: 'Ask before edits and commands, per your permission settings.' },
  { value: 'accept-edits', name: 'Accept edits', description: 'Approve file edits in the workspace without asking.' },
  { value: 'auto', name: 'Auto', description: 'Approve edits and safe commands; ask before irreversible actions.' },
  { value: 'plan', name: 'Plan', description: 'Plan carefully before executing a task.' },
];
const liveConfig = process.env.AGY_FAKE_CONFIG ? {
  family: 'gemini-4-neon', level: 'high', mode: 'default',
  options() {
    const fam = FAMILIES.find((f) => f[0] === this.family);
    const out = [{ id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: this.family, options: FAMILIES.map(([value, name]) => ({ value, name })) }];
    if (fam[2].length) out.push({ id: 'thought_level', name: 'Thinking Level', category: 'thought_level', type: 'select', currentValue: this.level, options: fam[2].map((value) => ({ value, name: LEVEL_NAMES[value] })) });
    out.push({ id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: this.mode, options: MODES });
    return out;
  },
  handle(msg) {
    if (msg.method !== 'session/set_config_option') return false;
    const reply = (body) => emit(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...body }));
    const fail = (message) => reply({ error: { code: -32602, message } });
    const p = msg.params ?? {};
    const { configId, value } = p;
    if (configId === 'model') {
      const fam = FAMILIES.find((f) => f[0] === value);
      if (!fam) return fail(`invalid value ${JSON.stringify(value)} for config option model`), true;
      this.family = value;
      if (!fam[2].includes(this.level)) this.level = fam[2].length ? 'high' : undefined; // carbon-like families reset to high
      if (fam[2].length && !this.level) this.level = 'high';
    } else if (configId === 'thought_level') {
      const fam = FAMILIES.find((f) => f[0] === this.family);
      if (!fam[2].includes(value)) return fail(`invalid value ${JSON.stringify(value)} for config option thought_level`), true;
      this.level = value;
    } else if (configId === 'mode') {
      if (!MODES.some((m) => m.value === value)) return fail(`Unknown mode: ${value}`), true;
      this.mode = value;
      emit(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: p.sessionId, update: { sessionUpdate: 'current_mode_update', currentModeId: value } } }));
    } else return fail(`unknown config option ${JSON.stringify(configId)}`), true;
    const configOptions = this.options();
    reply({ result: { configOptions } });
    emit(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: p.sessionId, update: { sessionUpdate: 'config_option_update', configOptions } } }));
    return true;
  },
} : null;

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    if (log) fs.appendFileSync(log, `${line}\n`);
    const parsedLine = JSON.parse(line);
    if (liveConfig && liveConfig.handle(parsedLine)) continue;
    if (replay && parsedLine.method === 'fake/finish') {
      const gate = entries[at];
      emit(JSON.stringify({ jsonrpc: '2.0', method: 'fake/finished', params: { waitingFor: gate ? gate.msg.method ?? `the answer to agy's request ${gate.msg.id}` : null } }));
      continue;
    }
    if (replay && parsedLine.method && parsedLine.id !== undefined && !entries.slice(at).some((e) => e.dir === 'out' && matches(e.msg, parsedLine))) {
      emit(JSON.stringify({ jsonrpc: '2.0', id: parsedLine.id, error: { code: -32601, message: `fake agy: this recording has no (further) ${parsedLine.method}` } }));
      continue;
    }
    backlog.push(parsedLine);
    drain();
  }
});
process.stdin.on('end', () => { if (!process.env.AGY_FAKE_IGNORE_STDIN_END) process.exit(0); }); // agy exits when its pipe closes
pump();
