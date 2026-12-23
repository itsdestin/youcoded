#!/usr/bin/env node
/**
 * mutation-check: "break the code on purpose" and see whether the tests notice.
 *
 * WHY this exists: a test that cannot fail protects nothing, and when we merge
 * several old tests into one new test we need proof the new one still catches
 * everything the old ones did. Earlier test rounds proved this by hand-editing
 * app source in random spots; this script is that procedure, saved.
 *
 * What it does
 *   1. Parses each --src file (oxc-parser, already a dependency of the build) and lists
 *      every small break it could make: flip a comparison (=== to !==, < to >=),
 *      swap && / ||, negate an if/ternary condition, drop a `!`, swap true/false,
 *      change a number by one, turn `return x` into `return`, delete a call statement.
 *   2. Picks N of them with a seeded random generator (same seed = same picks), skipping
 *      any break that would not even parse.
 *   3. For each one: writes the broken file, runs the given tests, restores the file,
 *      and records CAUGHT (tests failed) or MISSED (tests still passed).
 *   4. With --versus it runs a second test set on the SAME breaks and lists the breaks
 *      only one of the two sets caught: the old-vs-new comparison.
 *
 * Usage (run from youcoded/desktop):
 *   node scripts/mutation-check.mjs --src src/main/foo.ts[,src/main/bar.ts] \
 *        --tests tests/foo.test.ts[,tests/foo-more.test.ts] \
 *        [--versus tests/old-a.test.ts,tests/old-b.test.ts]   # second set, same breaks
 *        [--count 20] [--seed 1] [--lines 40-200]             # --lines only with ONE --src
 *        [--timeout 120] [--list] [--json out.json] [--no-baseline]
 *        [--only 3,5,9]   # rerun just those #numbers from an earlier run (same --src/--seed/--count/--lines)
 *   --list      only print the possible breaks (no test runs)
 *   --timeout   seconds before a run is killed; a hang counts as CAUGHT (infinite-loop break)
 *   --tests / --versus take paths or vitest filters (same as `vitest run <filter>`).
 *
 * Safety: the source file is always put back, on normal finish, Ctrl-C, SIGTERM and
 * crashes. For a hard kill (SIGKILL) a backup copy is kept in the OS temp folder and the
 * next run restores it first (several runs on different files may go at once). Always check `git status` shows your src file clean after.
 * Run it only in a worktree, never against the live app. Never edit src while it runs.
 *
 * Reading the result: MISSED is not automatically a gap. Some breaks change nothing a
 * user could notice (equivalent breaks). Read each MISSED line and decide: add a user-path
 * assertion, or note it as harmless.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const desktopDir = path.resolve(here, '..');
const require = createRequire(path.join(desktopDir, 'package.json'));
const { parseSync } = require('oxc-parser');

// ---------- args ----------
function parseArgs(argv) {
  const o = { count: 20, seed: 1, timeout: 120, list: false, baseline: true };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--src') o.src = next().split(',').filter(Boolean);
    else if (a === '--tests') o.tests = next().split(',').filter(Boolean);
    else if (a === '--versus') o.versus = next().split(',').filter(Boolean);
    else if (a === '--count') o.count = Number(next());
    else if (a === '--seed') o.seed = Number(next());
    else if (a === '--timeout') o.timeout = Number(next());
    else if (a === '--lines') o.lines = next().split('-').map(Number);
    else if (a === '--json') o.json = next();
    else if (a === '--only') o.only = next().split(',').map(Number); // rerun just these #ids from an earlier run (same seed/count/src)
    else if (a === '--list') o.list = true;
    else if (a === '--no-baseline') o.baseline = false;
    else { console.error(`unknown argument ${a}`); process.exit(2); }
  }
  if (!o.src || (!o.list && !o.tests)) {
    console.error('need --src <files> and --tests <files> (see the header of this script)');
    process.exit(2);
  }
  if (o.lines && o.src.length !== 1) { console.error('--lines needs exactly one --src'); process.exit(2); }
  return o;
}

// Small seeded generator so a run can be repeated exactly.
function mulberry32(seed) {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r;
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------- finding possible breaks ----------
const CMP_SWAP = { '===': '!==', '!==': '===', '==': '!=', '!=': '==', '<': '>=', '>=': '<', '>': '<=', '<=': '>', '+': '-', '-': '+' };
// Type-only syntax is erased at build time, so breaking it proves nothing. These TS
// wrappers hold real expressions, so we still look inside them.
const TS_EXPR_WRAPPERS = new Set(['TSAsExpression', 'TSNonNullExpression', 'TSSatisfiesExpression', 'TSTypeAssertion', 'TSParenthesizedType']);

function lineOf(src, pos) {
  let line = 1;
  for (let i = 0; i < pos; i++) if (src.charCodeAt(i) === 10) line++;
  return line;
}

function findMutations(file, src) {
  const lang = file.endsWith('x') ? 'tsx' : 'ts';
  const { program, errors } = parseSync(file, src, { lang });
  if (errors.length) throw new Error(`${file} does not parse before any break: ${errors[0].message}`);
  const out = [];
  const add = (kind, start, end, replacement, note) => {
    if (replacement === src.slice(start, end)) return;
    out.push({ file, kind, start, end, replacement, note, line: lineOf(src, start) });
  };
  const text = (n) => src.slice(n.start, n.end);

  const walk = (node, parent) => {
    if (!node || typeof node.type !== 'string') return;
    if (node.type.startsWith('TS') && !TS_EXPR_WRAPPERS.has(node.type)) return;
    switch (node.type) {
      case 'BinaryExpression': {
        const swap = CMP_SWAP[node.operator];
        if (swap && src.slice(node.left.end, node.right.start).includes(node.operator)) {
          const gap = src.slice(node.left.end, node.right.start);
          const at = node.left.end + gap.indexOf(node.operator);
          add('comparison', at, at + node.operator.length, swap, `${node.operator} -> ${swap}`);
        }
        break;
      }
      case 'LogicalExpression': {
        const swap = { '&&': '||', '||': '&&' }[node.operator];
        if (swap) {
          const gap = src.slice(node.left.end, node.right.start);
          const at = node.left.end + gap.indexOf(node.operator);
          add('logic', at, at + 2, swap, `${node.operator} -> ${swap}`);
        }
        break;
      }
      case 'Literal':
        if (typeof node.value === 'boolean' && text(node) === String(node.value)) {
          add('boolean', node.start, node.end, String(!node.value), `${node.value} -> ${!node.value}`);
        } else if (typeof node.value === 'number' && text(node) === node.raw && /^\d+$/.test(node.raw)) {
          add('number', node.start, node.end, String(node.value + 1), `${node.raw} -> ${node.value + 1}`);
        }
        break;
      case 'UnaryExpression':
        if (node.operator === '!') add('negation', node.start, node.end, text(node.argument), 'drop "!"');
        break;
      case 'IfStatement':
      case 'ConditionalExpression':
        add('condition', node.test.start, node.test.end, `!(${text(node.test)})`, 'negate condition');
        break;
      case 'ReturnStatement':
        if (node.argument) add('return', node.start, node.end, 'return;', 'drop returned value');
        break;
      case 'ExpressionStatement': {
        const e = node.expression;
        const inBlock = parent && (parent.type === 'BlockStatement' || parent.type === 'Program' || parent.type === 'StaticBlock');
        const call = e.type === 'CallExpression' || (e.type === 'AwaitExpression' && e.argument.type === 'CallExpression') || e.type === 'AssignmentExpression';
        if (inBlock && call) add('delete', node.start, node.end, ';', 'delete statement');
        break;
      }
    }
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'loc') continue;
      const v = node[key];
      if (Array.isArray(v)) v.forEach((c) => c && typeof c === 'object' && walk(c, node));
      else if (v && typeof v === 'object') walk(v, node);
    }
  };
  walk(program, null);
  return out;
}

function applyMutation(src, m) {
  return src.slice(0, m.start) + m.replacement + src.slice(m.end);
}

function parses(file, text) {
  const lang = file.endsWith('x') ? 'tsx' : 'ts';
  return parseSync(file, text, { lang }).errors.length === 0;
}

// ---------- always restore the file ----------
// WHY one backup file PER RUN (not one shared file): two runs on different source files can
// go at once, and a shared file made the second run's start-up "recovery" put the first run's
// source back while that run's break was being tested, giving it a false MISSED. A run now
// recovers only backups whose owning process is gone.
const backupPrefix = 'youcoded-mutation-check-backup-';
const backupPath = path.join(os.tmpdir(), `${backupPrefix}${process.pid}.json`);
const originals = new Map(); // absolute path -> original text
function persistBackup() {
  fs.writeFileSync(backupPath, JSON.stringify(Object.fromEntries(originals)));
}
function restoreAll() {
  for (const [p, text] of originals) {
    try { fs.writeFileSync(p, text); } catch { /* best effort: the backup file still has it */ }
  }
}
function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
function recoverOldBackup() {
  for (const name of fs.readdirSync(os.tmpdir())) {
    const m = name.startsWith(backupPrefix) && /-(\d+)\.json$/.exec(name);
    if (!m || Number(m[1]) === process.pid || pidAlive(Number(m[1]))) continue;
    const file = path.join(os.tmpdir(), name);
    try {
      const old = JSON.parse(fs.readFileSync(file, 'utf8'));
      for (const [p, text] of Object.entries(old)) {
        fs.writeFileSync(p, text);
        console.error(`restored ${p} from an earlier interrupted run`);
      }
    } catch { /* unreadable backup: nothing safe to do */ }
    fs.rmSync(file, { force: true });
  }
}
let finished = false;
function cleanup() {
  if (finished) return;
  finished = true;
  restoreAll();
  fs.rmSync(backupPath, { force: true });
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(sig, () => { cleanup(); process.exit(130); });
process.on('exit', cleanup);
process.on('uncaughtException', (e) => { console.error(e); cleanup(); process.exit(1); });

// ---------- running tests ----------
let currentChild = null;
function runTests(filters, timeoutSec) {
  return new Promise((resolve) => {
    const bin = path.join(desktopDir, 'node_modules', '.bin', process.platform === 'win32' ? 'vitest.cmd' : 'vitest');
    const child = spawn(bin, ['run', '--reporter=dot', ...filters], { cwd: desktopDir, env: { ...process.env, CI: '1' }, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' });
    currentChild = child;
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { out += d; });
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { process.kill(process.platform === 'win32' ? child.pid : -child.pid, 'SIGKILL'); } catch { /* already gone */ }
    }, timeoutSec * 1000);
    child.on('close', (code) => { clearTimeout(timer); currentChild = null; resolve({ code, timedOut, out }); });
  });
}
process.on('exit', () => { if (currentChild) { try { process.kill(-currentChild.pid, 'SIGKILL'); } catch { /* gone */ } } });

// ---------- main ----------
const opts = parseArgs(process.argv.slice(2));
recoverOldBackup();

const files = opts.src.map((s) => path.resolve(desktopDir, s));
const sources = new Map(files.map((f) => [f, fs.readFileSync(f, 'utf8')]));
let all = files.flatMap((f) => findMutations(f, sources.get(f)));
if (opts.lines) all = all.filter((m) => m.line >= opts.lines[0] && m.line <= opts.lines[1]);
const rel = (f) => path.relative(desktopDir, f);

if (opts.list) {
  for (const m of all) console.log(`${rel(m.file)}:${m.line}  ${m.kind}  ${m.note}`);
  console.log(`${all.length} possible breaks`);
  process.exit(0);
}

// Seeded shuffle, then take the first N that still parse.
const rand = mulberry32(opts.seed);
for (let i = all.length - 1; i > 0; i--) {
  const j = Math.floor(rand() * (i + 1));
  [all[i], all[j]] = [all[j], all[i]];
}
const picked = [];
for (const m of all) {
  if (picked.length >= opts.count) break;
  if (parses(m.file, applyMutation(sources.get(m.file), m))) picked.push(m);
}
if (!picked.length) { console.error('no usable breaks found'); process.exit(2); }

const sets = [{ name: 'A', filters: opts.tests }];
if (opts.versus) sets.push({ name: 'B', filters: opts.versus });

if (opts.baseline) {
  for (const s of sets) {
    const r = await runTests(s.filters, opts.timeout * 3);
    if (r.code !== 0) {
      console.error(`Set ${s.name} is not green on the untouched code, so a mutation run would mean nothing:\n${r.out.slice(-1500)}`);
      process.exit(2);
    }
    console.log(`baseline ${s.name}: green`);
  }
}

const results = [];
for (let i = 0; i < picked.length; i++) {
  if (opts.only && !opts.only.includes(i + 1)) continue;
  const m = picked[i];
  const abs = m.file;
  if (!originals.has(abs)) originals.set(abs, sources.get(abs));
  persistBackup();
  const row = { id: i + 1, file: rel(abs), line: m.line, kind: m.kind, note: m.note, verdict: {} };
  try {
    fs.writeFileSync(abs, applyMutation(sources.get(abs), m));
    for (const s of sets) {
      const r = await runTests(s.filters, opts.timeout);
      row.verdict[s.name] = r.code === 0 ? 'MISSED' : r.timedOut ? 'CAUGHT(timeout)' : 'CAUGHT';
    }
  } finally {
    fs.writeFileSync(abs, sources.get(abs));
    originals.delete(abs);
    persistBackup();
  }
  results.push(row);
  console.log(`#${row.id} ${row.file}:${row.line} [${row.kind}] ${row.note}  ->  ` + sets.map((s) => `${s.name}:${row.verdict[s.name]}`).join('  '));
}

const caught = (name) => results.filter((r) => r.verdict[name] !== 'MISSED').length;
console.log('');
for (const s of sets) console.log(`Set ${s.name}: caught ${caught(s.name)} / ${results.length}   (${s.filters.join(', ')})`);
if (sets.length === 2) {
  const onlyA = results.filter((r) => r.verdict.A !== 'MISSED' && r.verdict.B === 'MISSED');
  const onlyB = results.filter((r) => r.verdict.B !== 'MISSED' && r.verdict.A === 'MISSED');
  console.log(`Caught only by A: ${onlyA.length}`);
  for (const r of onlyA) console.log(`  #${r.id} ${r.file}:${r.line} ${r.note}`);
  console.log(`Caught only by B: ${onlyB.length}`);
  for (const r of onlyB) console.log(`  #${r.id} ${r.file}:${r.line} ${r.note}`);
}
console.log('Missed by every set:');
for (const r of results.filter((x) => sets.every((s) => x.verdict[s.name] === 'MISSED'))) console.log(`  #${r.id} ${r.file}:${r.line} [${r.kind}] ${r.note}`);
if (opts.json) fs.writeFileSync(opts.json, JSON.stringify({ seed: opts.seed, sets, results }, null, 2));
cleanup();
