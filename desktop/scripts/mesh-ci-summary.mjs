// Test-copy branch only: the totals and failures of one machine, from mesh-ci-reporter.mjs.
import fs from 'node:fs';

const file = process.env.MESH_CI_LOG || 'mesh-ci.jsonl';
if (!fs.existsSync(file)) { console.log('no test results were written'); process.exit(1); }
const rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const planned = rows.flatMap((r) => r.planned ?? []);
const done = rows.filter((r) => r.done);
const failures = rows.filter((r) => r.failed);
const sum = (k) => done.reduce((n, r) => n + r[k], 0);

console.log('===== failures =====');
for (const f of failures) console.log(`FAIL ${f.failed} > ${f.test}\n     ${f.why}`);
const finished = new Set(done.map((r) => r.done));
const queued = rows.flatMap((r) => (r.queued ? [r.queued] : []));
const ended = rows.some((r) => r.ended !== undefined);
// Cut off before the end: which files were this machine's is unknown, so every unfinished one is named.
const mine = ended ? queued : planned;
const open = mine.filter((p) => !finished.has(p));
console.log(ended ? '===== files that did not finish =====' : '===== THE RUN WAS CUT OFF; unfinished (includes other machines\' files) =====');
for (const p of open) console.log(p);
console.log('===== slowest files =====');
for (const r of [...done].sort((a, b) => b.ms - a.ms).slice(0, 8)) console.log(`${Math.round(r.ms / 1000)} s ${r.done}`);
console.log(`===== files ${done.length} of ${mine.length} finished; tests passed ${sum('passed')}, failed ${sum('failed_n')}, skipped ${sum('skipped')} =====`);
if (failures.length || open.length || !ended || !done.length) process.exit(1);
