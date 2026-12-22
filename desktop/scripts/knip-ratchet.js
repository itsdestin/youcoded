#!/usr/bin/env node
// `npm run knip`: runs knip and ratchets the two warning counts (unused exports, unused types)
// against knip-baseline.json. Above the baseline fails; below asks you to lower it in the same
// commit. Errors fail as in knip. Extra arguments pass through.
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const DESKTOP = path.join(__dirname, '..');
const BASELINE_PATH = path.join(DESKTOP, 'knip-baseline.json');
// The ratcheted categories. Everything else knip reports is either an error
// (knip's own exit code carries it) or a category this project has at zero.
const RATCHETED = ['exports', 'types'];

// Resolve knip's bin through its package.json rather than node_modules/.bin:
// the .bin entry is a shell shim on POSIX and a .cmd on Windows, and CI runs
// this on all three platforms. `process.execPath` is the node already running.
const knipPkg = JSON.parse(fs.readFileSync(path.join(DESKTOP, 'node_modules', 'knip', 'package.json'), 'utf8'));
const knipBin = path.join(DESKTOP, 'node_modules', 'knip', knipPkg.bin.knip);

const run = spawnSync(process.execPath, [knipBin, '--reporter', 'json', ...process.argv.slice(2)], {
  cwd: DESKTOP,
  encoding: 'utf8',
  // knip's JSON for this tree is ~100 KB; the default 1 MB buffer would be
  // enough today, but a truncated JSON here reads as "knip is broken".
  maxBuffer: 64 * 1024 * 1024,
});
// knip's configuration hints go to stderr; keep showing them.
if (run.stderr) process.stderr.write(run.stderr);
if (run.error) {
  console.error(`knip failed to start: ${run.error.message}`);
  process.exit(2);
}

let report;
try {
  report = JSON.parse(run.stdout);
} catch {
  process.stdout.write(run.stdout);
  console.error('\nknip-ratchet: could not parse knip --reporter json output (above).');
  process.exit(run.status || 2);
}

// ---- 2. print the findings ----
const counts = {};
const lines = [];
for (const entry of report.issues ?? []) {
  for (const [category, items] of Object.entries(entry)) {
    if (!Array.isArray(items) || items.length === 0) continue;
    counts[category] = (counts[category] ?? 0) + items.length;
    // `duplicates` is an array of GROUPS (one export under several names); flatten so every name prints.
    for (const item of items.flatMap((i) => (Array.isArray(i) ? i : [i]))) {
      // exports/types/enumMembers carry a line; dependency-style findings do not.
      const where = item.line ? `${entry.file}:${item.line}:${item.col}` : entry.file;
      lines.push(`${category.padEnd(12)} ${where}  ${item.name ?? ''}`.trimEnd());
    }
  }
}
// The `files` category is a list of unused files, not per-file items.
for (const f of report.files ?? []) {
  counts.files = (counts.files ?? 0) + 1;
  lines.push(`${'files'.padEnd(12)} ${f}`);
}
lines.sort();
if (lines.length) process.stdout.write(lines.join('\n') + '\n\n');

const summary = Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(', ');
console.log(`knip: ${summary || 'no findings'}`);

// ---- 3. knip's own verdict on the error-severity categories ----
let failed = false;
if (run.status !== 0) {
  console.error(`knip exited ${run.status}: an error-severity category above is non-empty (knip.jsonc → rules).`);
  failed = true;
}

// ---- 4 + 5. the ratchet ----
const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
for (const category of RATCHETED) {
  const now = counts[category] ?? 0;
  const max = baseline[category];
  if (typeof max !== 'number') {
    console.error(`knip-ratchet: knip-baseline.json has no numeric "${category}" entry.`);
    failed = true;
  } else if (now > max) {
    console.error(
      `FAIL  knip ${category}: ${now} unused, baseline allows ${max}. ` +
      `This change ADDS unused ${category === 'types' ? 'exported types' : 'exports'} — ` +
      `remove them (or their \`export\`) rather than raising the number in knip-baseline.json.`,
    );
    failed = true;
  } else if (now < max) {
    console.log(
      `ratchet  knip ${category}: ${now} unused, below the baseline of ${max}. ` +
      `Lower "${category}" to ${now} in knip-baseline.json in this same commit so it cannot creep back up.`,
    );
  } else {
    console.log(`ok       knip ${category}: ${now} unused (at the baseline).`);
  }
}

process.exit(failed ? 1 : 0);
