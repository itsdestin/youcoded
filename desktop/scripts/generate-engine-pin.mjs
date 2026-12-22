#!/usr/bin/env node
// Regenerates ENGINE_ASSETS and ARG_ALIASES for src/main/engine/engine-pin.ts from upstream:
//   node scripts/generate-engine-pin.mjs <tag> [--binary <path/to/llama-server>]
// Paste the rows, bump ENGINE_VERSION, re-run the test-engine/ probes.
// Sources: the release API (names, sha256), release.yml at the tag (ROCm targets), --help (aliases).
// Fetching stays inside main() so tests can import the parsers.
import { execFile } from 'child_process';
import { pathToFileURL } from 'url';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

// `runtimeSuffix` is a separate archive the backend needs to boot (Windows CUDA runtime).
const WANTED = [
  { platform: 'win32',  arch: 'x64',   backend: 'vulkan', suffix: 'bin-win-vulkan-x64.zip' },
  { platform: 'win32',  arch: 'x64',   backend: 'cpu',    suffix: 'bin-win-cpu-x64.zip' },
  { platform: 'win32',  arch: 'arm64', backend: 'cpu',    suffix: 'bin-win-cpu-arm64.zip' },
  { platform: 'win32',  arch: 'x64',   backend: 'cuda',   suffix: 'bin-win-cuda-12.4-x64.zip', runtimeSuffix: 'bin-win-cuda-12.4-x64.zip' },
  { platform: 'win32',  arch: 'x64',   backend: 'rocm',   suffix: 'bin-win-rocm-10.0-x64.zip', rocmJob: 'windows-rocm' },
  { platform: 'darwin', arch: 'arm64', backend: 'metal',  suffix: 'bin-macos-arm64.tar.gz' },
  { platform: 'darwin', arch: 'x64',   backend: 'metal',  suffix: 'bin-macos-x64.tar.gz' },
  { platform: 'linux',  arch: 'x64',   backend: 'vulkan', suffix: 'bin-ubuntu-vulkan-x64.tar.gz' },
  { platform: 'linux',  arch: 'x64',   backend: 'cpu',    suffix: 'bin-ubuntu-x64.tar.gz' },
  { platform: 'linux',  arch: 'x64',   backend: 'rocm',   suffix: 'bin-ubuntu-rocm-10.0-x64.tar.gz', rocmJob: 'ubuntu-24-rocm' },
  { platform: 'linux',  arch: 'arm64', backend: 'vulkan', suffix: 'bin-ubuntu-vulkan-arm64.tar.gz' },
  { platform: 'linux',  arch: 'arm64', backend: 'cpu',    suffix: 'bin-ubuntu-arm64.tar.gz' },
];

// Windows zips are flat; tar.gz archives nest under llama-<tag>/.
export function binaryRelPathFor(suffix, tag) {
  return suffix.endsWith('.zip') ? 'llama-server.exe' : `llama-${tag}/llama-server`;
}

/** ROCm compute targets per build, read from the release workflow's job blocks. */
export function parseGfxTargets(workflowYaml) {
  const out = {};
  let job = null;
  for (const line of workflowYaml.split('\n')) {
    const jobLine = line.match(/^ {2}([A-Za-z0-9_-]+):\s*$/);
    if (jobLine) { job = jobLine[1]; continue; }
    const targets = line.match(/^\s*gpu_targets:\s*["']([^"']+)["']\s*$/);
    if (targets && job) out[job] = targets[1].split(';').map((t) => t.trim()).filter(Boolean);
  }
  return out;
}

// The LAST flag has no comma: the only reliable end of an option's spellings.
function parseHelpOptions(helpText) {
  const opts = [];
  let cur = null;
  for (const line of helpText.split('\n')) {
    if (/^-{5}/.test(line)) { cur = null; continue; }   // ----- section header -----
    if (line === '' || /^\s/.test(line)) {
      const env = line.match(/\(env:\s+([A-Z0-9_]+)\)/);
      if (env && cur) cur.env = env[1];                 // env always sits on a continuation line
      continue;
    }
    if (!line.startsWith('-')) { cur = null; continue; }
    const flags = [];
    for (const token of line.trim().split(/\s+/)) {
      const more = token.endsWith(',');
      const name = more ? token.slice(0, -1) : token;
      if (!/^--?[A-Za-z0-9][A-Za-z0-9-]*$/.test(name)) break;
      flags.push(name);
      if (!more) break;
    }
    if (!flags.length) { cur = null; continue; }
    cur = { flags, env: null };
    opts.push(cur);
  }
  return opts;
}

/**
 * An on/off pair prints on one line, and the OFF short lacks "no-" (-nkvo). OFF spellings are the
 * trailing run, so scan from the end. An option with only a --no- long is returned whole.
 */
function splitNegations(flags) {
  let i = flags.length;
  while (i > 0) {
    const f = flags[i - 1];
    if (f.startsWith('--') && !f.startsWith('--no-')) break;
    i--;
  }
  const positive = flags.slice(0, i);
  return positive.some((f) => f.startsWith('--')) ? { positive, negative: flags.slice(i) } : { positive: flags, negative: [] };
}

/**
 * Alternate spelling -> canonical long name (identity omitted). Negations resolve to
 * `no-<canonical>`, never `<canonical>`: collapsing them would silently invert a user's flag.
 */
export function parseArgAliases(helpText) {
  const table = {};
  for (const opt of parseHelpOptions(helpText)) {
    const { positive, negative } = splitNegations(opt.flags);
    const longs = positive.filter((f) => f.startsWith('--')).map((f) => f.slice(2));
    if (!longs.length) continue;   // short-only options do not exist today; nothing to canonicalise to
    let canonical = null;
    if (opt.env) {
      const fromEnv = opt.env.replace(/^LLAMA_ARG_/, '').replace(/^LLAMA_/, '').toLowerCase().replace(/_/g, '-');
      canonical = longs.find((l) => l === fromEnv) ?? null;
    }
    canonical ??= longs[longs.length - 1];
    const bare = (f) => (f.startsWith('--') ? f.slice(2) : f.slice(1));
    // The env var names the ON spelling, so it goes with the positives.
    for (const f of [...positive.map(bare), ...(opt.env ? [opt.env] : [])]) {
      if (f !== canonical) table[f] = canonical;
    }
    for (const f of negative.map(bare)) {
      if (f !== `no-${canonical}`) table[f] = `no-${canonical}`;
    }
  }
  return table;
}

/** One ENGINE_ASSETS row per WANTED entry, or a `problem` string naming exactly
 *  what upstream did not provide (never a guess — the row is dropped and the
 *  maintainer is told which asset/job to look at). */
export function buildAssetRows(release, tag, gfxByJob = {}) {
  const assets = release?.assets ?? [];
  const rows = [];
  const problems = [];
  for (const w of WANTED) {
    const name = `llama-${tag}-${w.suffix}`;
    const asset = assets.find((a) => a.name === name);
    if (!asset) { problems.push(`missing upstream asset: ${name} — upstream naming changed? Update WANTED in generate-engine-pin.mjs.`); continue; }
    const sha256 = String(asset.digest ?? '').replace(/^sha256:/, '');
    if (!/^[0-9a-f]{64}$/.test(sha256)) { problems.push(`no sha256 digest on ${name} — compute it manually and paste.`); continue; }
    const row = {
      platform: w.platform, arch: w.arch, backend: w.backend, assetName: name, sha256,
      binaryRelPath: binaryRelPathFor(w.suffix, tag),
    };
    if (w.runtimeSuffix) {
      // The cudart archive carries no tag in its name (checked against the
      // b10665 release listing), so it is looked up by the literal name.
      const runtimeName = `cudart-llama-${w.runtimeSuffix}`;
      const runtimeAsset = assets.find((a) => a.name === runtimeName);
      const runtimeSha = String(runtimeAsset?.digest ?? '').replace(/^sha256:/, '');
      if (!/^[0-9a-f]{64}$/.test(runtimeSha)) { problems.push(`no usable ${runtimeName} for ${name} — the CUDA build cannot boot without its runtime.`); continue; }
      row.runtime = { assetName: runtimeName, sha256: runtimeSha };
    }
    if (w.rocmJob) {
      const targets = gfxByJob[w.rocmJob];
      if (!targets?.length) { problems.push(`no gpu_targets for job "${w.rocmJob}" in .github/workflows/release.yml@${tag} — re-check the ROCm target list by hand.`); continue; }
      row.gfxTargets = targets;
    }
    rows.push(row);
  }
  return { rows, problems };
}

/** A row as it is pasted into ENGINE_ASSETS — one line, keys in interface order. */
export function formatAssetRow(row) {
  const parts = [
    `platform: '${row.platform}'`, `arch: '${row.arch}'`, `backend: '${row.backend}'`,
    `assetName: '${row.assetName}'`, `sha256: '${row.sha256}'`, `binaryRelPath: '${row.binaryRelPath}'`,
  ];
  if (row.runtime) parts.push(`runtime: { assetName: '${row.runtime.assetName}', sha256: '${row.runtime.sha256}' }`);
  if (row.gfxTargets) parts.push(`gfxTargets: [${row.gfxTargets.map((t) => `'${t}'`).join(', ')}]`);
  return `  { ${parts.join(', ')} },`;
}

/** The ARG_ALIASES block, wrapped so 300-odd pairs do not become 300 lines. */
export function formatArgAliases(table) {
  const entries = Object.keys(table).sort().map((k) => `${/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : `'${k}'`}: '${table[k]}',`);
  const lines = [];
  let line = ' ';
  for (const e of entries) {
    if (line.length + e.length + 1 > 96) { lines.push(line); line = ' '; }
    line += ` ${e}`;
  }
  if (line.trim()) lines.push(line);
  return lines.join('\n');
}

async function main() {
  const args = process.argv.slice(2);
  const binaryIdx = args.indexOf('--binary');
  const binary = binaryIdx >= 0 ? args[binaryIdx + 1] : null;
  // Drop --binary and its value first. The >= 0 guard matters: without it the tag itself is dropped.
  const positional = args.filter((a, i) => !a.startsWith('--') && !(binaryIdx >= 0 && i === binaryIdx + 1));
  const tag = positional[0];
  if (!tag || (binaryIdx >= 0 && !binary)) {
    console.error('usage: generate-engine-pin.mjs <release-tag> [--binary <path/to/llama-server>]');
    process.exit(1);
  }

  const res = await fetch(`https://api.github.com/repos/ggml-org/llama.cpp/releases/tags/${tag}`);
  if (!res.ok) { console.error(`GitHub API ${res.status} for release ${tag}`); process.exit(1); }
  const release = await res.json();

  const wfRes = await fetch(`https://raw.githubusercontent.com/ggml-org/llama.cpp/${tag}/.github/workflows/release.yml`);
  if (!wfRes.ok) { console.error(`release.yml@${tag} → HTTP ${wfRes.status}; the ROCm gfx target list cannot be read.`); process.exit(1); }
  const gfxByJob = parseGfxTargets(await wfRes.text());

  const { rows, problems } = buildAssetRows(release, tag, gfxByJob);
  for (const p of problems) console.error(`// PROBLEM: ${p}`);
  for (const row of rows) console.log(formatAssetRow(row));
  console.log(`\n// ENGINE_VERSION = '${tag}'`);

  if (!binary) {
    console.error('\n// ARG_ALIASES NOT regenerated — pass --binary <path/to/llama-server> for the pinned build.');
    return;
  }
  // `--help` only prints and exits; it opens no port and loads no model.
  const { stdout } = await execFileAsync(binary, ['--help'], { maxBuffer: 8 * 1024 * 1024 });
  const table = parseArgAliases(stdout);
  // Emitted WITH the Object.assign(Object.create(null), …) wrapper, so pasting
  // it keeps the table prototype-less — see the WHY on ARG_ALIASES itself.
  console.log(`\n// ARG_ALIASES (${Object.keys(table).length} aliases, from ${tag} --help)`);
  console.log(`export const ARG_ALIASES: Record<string, string> = Object.assign(Object.create(null), {\n${formatArgAliases(table)}\n});`);
}

// Run the fetching half ONLY when executed directly. Importing this file (the
// test does) must stay side-effect free — see the header note.
if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await main();
}
