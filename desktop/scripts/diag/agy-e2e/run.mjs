#!/usr/bin/env node
// Run real Antigravity chats through YouCoded's real backend and keep what was said and what would be drawn.
//
//   npm run build:main
//   node scripts/diag/agy-e2e/run.mjs --agy <path to the real agy> --home <private home> --out <folder> [--stop-at 85] coding web …
//
// SPENDS the signed-in account's Antigravity limit. It never signs in or out, never uses the real home, and ends if ~/.gemini appears.
// Per scenario, in <out>/<name>/: acp/*.jsonl (what agy and the app said to each other), pushes.jsonl (what a screen received),
// chat.txt (what it would draw), notes.json.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { deflateSync } from 'node:zlib';
import { Backend, acceptReporter, assertRealHomeUntouched, loadDraw, makeBin, sleep, usageLeft } from './rig.mjs';
import { SCENARIOS } from './scenarios.mjs';

const argv = process.argv.slice(2); const names = []; const opt = {};
while (argv.length) { const a = argv.shift(); if (a.startsWith('--')) opt[a.slice(2)] = argv.shift(); else names.push(a); }
if (!opt.agy || !opt.home || !opt.out || names.some((n) => !SCENARIOS[n])) { console.error(`need --agy, --home, --out; scenarios: ${Object.keys(SCENARIOS).join(' ')}`); process.exit(2); }
const out = path.resolve(opt.out); const home = path.resolve(opt.home); const stopAt = Number(opt['stop-at'] ?? 85);

/** A 64x64 red PNG, made here so no picture has to be carried along. */
function redPng() {
  const table = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = table[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const body = Buffer.concat([Buffer.from(type), data]); const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body)); return Buffer.concat([len, body, sum]); };
  const head = Buffer.alloc(13); head.writeUInt32BE(64, 0); head.writeUInt32BE(64, 4); head[8] = 8; head[9] = 2;
  const row = Buffer.concat([Buffer.from([0]), Buffer.concat(Array(64).fill(Buffer.from([220, 30, 30])))]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(Buffer.concat(Array(64).fill(row)))), chunk('IEND', Buffer.alloc(0))]);
}

assertRealHomeUntouched();
fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(out, { recursive: true });
acceptReporter(home);
const draw = await loadDraw(out);
const first = await usageLeft(opt.agy, home); console.log('limits left before:', first);
let left = first;

for (const name of names) {
  if (left['gemini-5h'] <= stopAt) { console.log(`stopping before ${name}: ${left['gemini-5h']}% of the 5-hour limit left`); break; }
  const dir = path.join(out, name); fs.rmSync(dir, { recursive: true, force: true }); fs.mkdirSync(dir, { recursive: true });
  const cwd = path.join(dir, 'project'); fs.mkdirSync(path.join(cwd, 'src'), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'README.md'), '# Sums\n\nA tiny project.\n'); fs.writeFileSync(path.join(cwd, 'src/calc.py'), 'def add(a, b):\n    return a + b\n\n# TODO: subtract\n');
  fs.writeFileSync(path.join(cwd, 'test_calc.py'), 'from src.calc import add\nassert add(2, 3) == 5\nprint("ok")\n');
  const sh = (cmd) => new Promise((r) => execFile('/bin/sh', ['-c', cmd], { cwd }, (_e, o, e) => r(`${o}${e}`.trim())));
  await sh('git init -q . && git add . && git -c user.name=t -c user.email=t@example.com commit -qm start'); // no remote: nothing can be pushed
  const picture = path.join(dir, 'red.png'); fs.writeFileSync(picture, redPng());
  const acp = path.join(dir, 'acp'); const bin = makeBin(path.join(dir, 'bin'), path.resolve(opt.agy), acp);
  const start = () => Backend.start({ home, bin, userData: path.join(home, '.config/youcoded-e2e'), logFile: path.join(dir, 'backend.log') });
  const notes = []; const note = (what, value) => { notes.push({ what, value }); console.log(`  ${what}:`, value); };
  console.log(`== ${name}`); const t0 = Date.now();
  const c = { cwd, note, sh, sleep, picture, b: await start(), earlier: [],
    restart: async () => { c.earlier.push(...c.b.pushes); await c.b.stop(); c.b = await start(); },
    agyPid: () => Number(fs.readFileSync(path.join(acp, fs.readdirSync(acp).filter((f) => f.endsWith('.pid')).sort().at(-1)), 'utf8')) };
  let chats = [];
  try { chats = [await SCENARIOS[name](c)].flat(); await sleep(1500); }
  catch (error) { note('SCENARIO FAILED', String(error.stack ?? error)); }
  const pushes = [...c.earlier, ...c.b.pushes];
  const ids = chats.length ? chats.map((x) => x.id) : [...new Set(pushes.filter((p) => p.type === 'transcript:event').map((p) => p.payload.sessionId))];
  fs.writeFileSync(path.join(dir, 'pushes.jsonl'), pushes.filter((p) => !/^(status:data|pty:|terminal:)/.test(p.type)).map((p) => JSON.stringify(p)).join('\n'));
  let text = ''; for (const id of ids) { try { text += `${draw.describeChat(draw.foldPushes(id, pushes))}\n\n`; } catch (e) { text += `could not draw ${id}: ${e.stack}\n`; } }
  fs.writeFileSync(path.join(dir, 'chat.txt'), text);
  await c.b.stop(); assertRealHomeUntouched();
  left = await usageLeft(opt.agy, home); note('seconds', Math.round((Date.now() - t0) / 1000)); note('limits left', left);
  fs.writeFileSync(path.join(dir, 'notes.json'), JSON.stringify(notes, null, 1));
}
console.log('limits left after:', left, 'used:', Math.round((first['gemini-5h'] - left['gemini-5h']) * 100) / 100, '% of one 5-hour limit');
