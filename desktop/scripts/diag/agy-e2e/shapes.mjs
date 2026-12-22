#!/usr/bin/env node
// Lists the message kinds, tools and argument keys in recordings, for diffing two agy versions
// (docs/agy-dependencies.md):
//   node scripts/diag/agy-e2e/shapes.mjs <recordings>.jsonl
// Keys only, never values.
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
