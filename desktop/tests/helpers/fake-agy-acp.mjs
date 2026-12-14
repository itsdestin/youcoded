// A fake `agy acp`: replays a recorded session (tests/fixtures/agy-acp/*.jsonl, real traffic from agy 1.5.30)
// over stdio, so the client and translator are tested against what Antigravity actually said without running it.
//
// Replay rules (deterministic, no timers):
//  - walk the recording in order. An `in` entry (agent -> client) is written out as soon as the walk reaches it.
//  - an `out` entry (client -> agent) is a gate: the walk waits until the client sends the matching message
//    (same method for a request or notification; same id for a response to an agent request).
//  - a response's id is rewritten to the id the client actually used for the matching request.
// Env: AGY_FAKE_STDERR=<n> writes n bytes to stderr at start; AGY_FAKE_ENV_DUMP=<file> dumps its environment; AGY_FAKE_LOG=<file> appends every line the client sent; AGY_FAKE_CRASH_AFTER=<n> exits(137) after writing n
// `in` entries; AGY_FAKE_GRANDCHILD / AGY_FAKE_IGNORE_STDIN_END: see below; AGY_FAKE_INJECT=<json array of {after:n, line:string}> writes extra raw lines after n `in` entries.
import fs from 'node:fs';
import { spawn } from 'node:child_process';

const [, , fixture] = process.argv;
const entries = fs.readFileSync(fixture, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const log = process.env.AGY_FAKE_LOG;
const crashAfter = process.env.AGY_FAKE_CRASH_AFTER ? Number(process.env.AGY_FAKE_CRASH_AFTER) : null;
const inject = process.env.AGY_FAKE_INJECT ? JSON.parse(process.env.AGY_FAKE_INJECT) : [];

// AGY_FAKE_ENV_DUMP=<file>: write the environment this process was started with, so a test can see what the client passed down.
if (process.env.AGY_FAKE_ENV_DUMP) fs.writeFileSync(process.env.AGY_FAKE_ENV_DUMP, JSON.stringify(process.env));

// AGY_FAKE_GRANDCHILD=<file>: start a long-lived child (what agy's own tool process is) and write its pid to <file> once it runs.
// AGY_FAKE_IGNORE_STDIN_END=1: do not exit when stdin closes (a wedged agy), so close() has to escalate to a kill.
if (process.env.AGY_FAKE_GRANDCHILD) {
  const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  fs.writeFileSync(process.env.AGY_FAKE_GRANDCHILD, String(grand.pid));
}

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
    if (!entry || entry.dir === 'err') { if (entry) { at += 1; continue; } return; }
    if (entry.dir === 'out') return; // gate: wait for the client
    const msg = entry.msg;
    if (msg.id !== undefined && msg.method === undefined && idMap.has(msg.id)) msg.id = idMap.get(msg.id);
    emit(JSON.stringify(msg));
    written += 1;
    at += 1;
  }
}

function matches(expected, got) {
  if (expected.method !== undefined) return got.method === expected.method;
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

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    if (log) fs.appendFileSync(log, `${line}\n`);
    backlog.push(JSON.parse(line));
    drain();
  }
});
process.stdin.on('end', () => { if (!process.env.AGY_FAKE_IGNORE_STDIN_END) process.exit(0); }); // agy exits when its pipe closes
pump();
