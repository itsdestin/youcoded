#!/usr/bin/env node
// What kinds of message, tool and argument a set of Antigravity recordings holds, one line each, sorted: for comparing two versions.
//
//   node scripts/diag/agy-e2e/shapes.mjs tests/fixtures/agy/*.jsonl > old.txt     (every recording the app is tested against)
//   node scripts/diag/agy-e2e/shapes.mjs <new recordings>.jsonl > new.txt && diff old.txt new.txt
//
// WHY names and keys only, never values: a new line is what an update added (a tool, an argument, a _meta field); the replay tests
// (tests/agy-replay.test.ts) then say whether the app still handles it. Reads only what agy sent (`dir: "in"`). Procedure: docs/agy-dependencies.md.
import fs from 'node:fs';
const out = new Set();
const keys = (o) => (o && typeof o === 'object' && !Array.isArray(o) ? Object.keys(o).sort().join(',') : typeof o);
for (const f of process.argv.slice(2)) for (const line of fs.readFileSync(f, 'utf8').split('\n')) {
  if (!line.trim()) continue; const { dir, msg } = JSON.parse(line); if (dir !== 'in' || !msg) continue;
  if (msg.method) out.add(`message  ${msg.method}`);
  if (msg.error) out.add(`error    ${msg.error.code}`);
  const ask = msg.method === 'session/request_permission';
  const u = msg.params?.update ?? msg.params?.toolCall; if (!u) continue;
  if (u.sessionUpdate) out.add(`update   ${u.sessionUpdate}`);
  if (u.name) out.add(`${ask ? 'ask ' : 'tool'}     ${u.name} (${u.kind ?? '?'}): ${keys(u.rawInput ?? u.args)}`);
  const meta = u._meta?.antigravity;
  if (meta) for (const [k, v] of Object.entries(meta)) out.add(`_meta    ${k}: ${keys(v)}${v?.trigger ? ` trigger ${v.trigger.type}` : ''}`);
}
console.log([...out].sort().join('\n'));
