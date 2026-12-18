#!/usr/bin/env node
// A small PAID test of the native harness's reasoning work, against the real OpenRouter.
//
//   node test-engine/reasoning-live-check.mjs --list
//   node test-engine/reasoning-live-check.mjs --dry-run --test all [--out report.json]      # free, no key
//   node test-engine/reasoning-live-check.mjs --test southpark --key-file <path> --max-usd 1 --out report.json
//
// Flags: --test <name[,name]|all>   southpark | memory-ab | effort-claude | afford-402
//        --key-file <path>          OpenRouter key, alone in a file (required to spend)
//        --max-usd <n>              hard spending cap, default 1.00, summed from provider-reported cost
//        --out <path>               JSON report
//        --dry-run                  every test against a pretend OpenRouter (no spending, no key)
//        --yes                      confirm the spend without a prompt (needed when stdin is not a terminal)
//        --catalog <file>           read the model catalog from a saved /api/v1/models JSON instead of fetching it
//        --deepseek-model/--claude-model/--opus-model <id>   override a test's model
//        --memory-repeats <n>       runs per arm in memory-ab (default 2)
//        --timeout <seconds>        per run wall clock (default 600)
//        --run-anyway               afford-402: send the request even if the key's credit would not refuse it
// Exit codes: 0 every test passed or was inconclusive · 1 a test failed · 2 usage/config error · 3 stopped by the cap.
//
// WHY this exists next to harness-eval.mjs: that evaluator builds its model with the OLD OpenAI-compatible client and
// sends no thinking settings, so it cannot test the reasoning layer. Here every run is a HarnessSession built through
// the app's real provider registry (src/main/harness/eval/reasoning-live.ts).
//
// THE KEY arrives by file or not at all, never by environment variable, and this process REFUSES to start when
// OPENROUTER_API_KEY is set: the model's Bash tool spawns descendants that can read /proc/<pid>/environ of every
// ancestor, and `delete process.env.X` does not rewrite it. The config (key included) goes to each worker over stdin;
// the worker gets an allowlisted environment and an EMPTY home folder, so nothing of the app's (~/.youcoded, userData,
// ~/.claude) is reachable by name from the run. The mechanism is shared with harness-eval.mjs (loadApiKey, workerEnv,
// scrubProcessTitle). Guard: tests/reasoning-live-check-key-leak.test.ts.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { spawn } from 'child_process';
import { loadApiKey, workerEnv, scrubProcessTitle, redactKey, fetchKeyUsage } from './harness-eval.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(HERE, '..');
const WORKER = path.join(HERE, 'reasoning-live-check-worker.mjs');
const DIST = path.join(DESKTOP, 'dist');
const MODULE = path.join(DIST, 'main/harness/eval/reasoning-live.js');
const TESTS = ['southpark', 'memory-ab', 'effort-claude', 'afford-402'];
const MODELS_URL = 'https://openrouter.ai/api/v1/models';
const KEY_URL = 'https://openrouter.ai/api/v1/key';
const DRY_PLACEHOLDER_KEY = 'dry-run-placeholder-not-a-key';

class UsageError extends Error {}

function parseArgs(argv) {
  const flag = (name) => {
    const i = argv.indexOf(name);
    if (i === -1) return undefined;
    const v = argv[i + 1];
    if (v === undefined || v.startsWith('--')) throw new UsageError(`reasoning-live-check: ${name} needs a value.`);
    return v;
  };
  return {
    list: argv.includes('--list'), dryRun: argv.includes('--dry-run'), yes: argv.includes('--yes'), runAnyway: argv.includes('--run-anyway'),
    test: flag('--test'), keyFile: flag('--key-file'), maxUsd: flag('--max-usd'), out: flag('--out'), catalog: flag('--catalog'),
    deepseek: flag('--deepseek-model'), claude: flag('--claude-model'), opus: flag('--opus-model'),
    memoryRepeats: flag('--memory-repeats'), timeout: flag('--timeout'),
  };
}

const usd = (n) => (Number.isFinite(n) ? `$${n < 0.01 ? n.toFixed(4) : n.toFixed(3)}` : 'unpriced');
const num = (n) => (typeof n === 'number' ? n.toLocaleString('en-US') : '-');

/** Fixed-width table of runs-to-be, with the estimate per run. */
function printPlan(plans, maxUsd) {
  console.log('\nPlan');
  let typical = 0; let ceiling = 0;
  for (const { test, runs, estimates } of plans) {
    console.log(`  ${test}`);
    runs.forEach((spec, i) => {
      const e = estimates[i];
      typical += e.typicalUsd; ceiling += e.ceilingUsd;
      console.log(`    ${spec.arm}${spec.repeat > 1 ? ` #${spec.repeat}` : ''}  ${spec.modelId}  typical ${usd(e.typicalUsd)}  worst case ${usd(e.ceilingUsd)}`);
      console.log(`      worst case = ${e.ceilingNote}`);
    });
    const t = estimates.reduce((s, e) => s + e.typicalUsd, 0);
    const c = estimates.reduce((s, e) => s + e.ceilingUsd, 0);
    console.log(`    test total: typical ${usd(t)}, worst case ${usd(c)}`);
  }
  console.log(`\nAll selected: typical ${usd(typical)}, worst case ${usd(ceiling)}; the run is hard-capped at ${usd(maxUsd)} of provider-reported cost.`);
  console.log('Typical = a stated guess (requests x tokens at catalog prices); worst case = every allowed request at its full allowance. Neither is a promise: the cap is.');
  return { typical, ceiling };
}

async function loadCatalogRows(file) {
  let text;
  if (file) {
    text = fs.readFileSync(file, 'utf8');
  } else {
    const res = await fetch(MODELS_URL, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) throw new Error(`GET ${MODELS_URL} returned HTTP ${res.status}`);
    text = await res.text();
  }
  const rows = JSON.parse(text)?.data;
  if (!Array.isArray(rows)) throw new Error('the model catalog has no data array');
  return rows;
}

/** One worker, one run. The config (key included) goes over stdin. */
function runWorker(config, { apiKey, home, timeoutMs }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [WORKER], {
      stdio: ['pipe', 'pipe', 'pipe'],
      // Allowlisted environment plus an EMPTY home folder: os.homedir() inside the run is not the operator's.
      env: { ...workerEnv(), HOME: home, USERPROFILE: home },
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(config));
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    let stdout = ''; let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; process.stderr.write(redactKey(c, apiKey)); });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill('SIGTERM'); setTimeout(() => child.kill('SIGKILL'), 5_000).unref(); }, timeoutMs);
    child.on('error', (err) => { clearTimeout(timer); resolve({ error: `could not spawn the worker: ${err.message}` }); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) return resolve({ error: `worker exceeded ${Math.round(timeoutMs / 1000)}s and was killed; what it had spent is still spent` });
      if (code !== 0) return resolve({ error: `worker ${code === null ? `was killed by ${signal}` : `exited ${code}`}: ${redactKey(stderr.trim().slice(-1500), apiKey)}` });
      try { resolve({ result: JSON.parse(stdout) }); } catch (err) { resolve({ error: `worker printed non-JSON: ${err.message}` }); }
    });
  });
}

function printRun(r) {
  const label = `${r.test} / ${r.arm}${r.repeat > 1 ? ` #${r.repeat}` : ''}`;
  const src = r.dryRun ? ' (mock)' : '';
  const sources = new Set(r.requests.filter((q) => q.status !== null && q.status < 400).map((q) => q.costSource));
  const costNote = r.dryRun ? 'mock cost' : sources.size === 1 && sources.has('provider') ? 'provider-reported' : `includes our estimate for ${r.costUnreportedRequests} request(s)`;
  console.log(`\n[${label}]${src}  ${r.verdict.toUpperCase()}  (${r.outcome})`);
  console.log(`  requests ${r.requests.length} (${r.steps} answered)   tool calls ${r.toolCalls}   time ${(r.wallMs / 1000).toFixed(1)}s`);
  console.log(`  tokens   input ${num(r.inputTokens)}   output ${num(r.outputTokens)}   reasoning ${num(r.reasoningTokens)}`);
  console.log(`  cost     ${usd(r.costUsd)} ${costNote}`);
  console.log(`  ended    ${r.stopReasons.join(' > ') || '(no turn finished)'}`);
  if (r.recoveryPaths.length) console.log(`  recovery ${r.recoveryPaths.join(' | ')}`);
  for (const n of r.notes) console.log(`  note     ${n}`);
  if (r.error && r.outcome !== 'complete') console.log(`  error    ${r.error}`);
  console.log(`  answer   ${JSON.stringify(r.finalText.slice(0, 160))}`);
}

/** Test-level verdict: the cross-run checks no single run can make. */
function summarizeTest(name, results) {
  const notes = [];
  if (results.length === 0) return { verdict: 'inconclusive', notes: ['no run happened'] };
  let verdict = results.some((r) => r.verdict === 'fail') ? 'fail' : results.every((r) => r.verdict === 'pass') ? 'pass' : 'inconclusive';
  if (name === 'effort-claude' && results.length === 2 && verdict === 'pass') {
    const low = results.find((r) => r.arm === 'effort-low'); const high = results.find((r) => r.arm === 'effort-high');
    notes.push(`reasoning tokens: low ${low.reasoningTokens}, high ${high.reasoningTokens}`);
    if (high.reasoningTokens === low.reasoningTokens) { verdict = 'inconclusive'; notes.push('both accepted, but reasoning tokens did not differ (a one-line prompt may not need more thinking)'); }
    else if (high.reasoningTokens < low.reasoningTokens) { verdict = 'inconclusive'; notes.push('both accepted, but high thought LESS than low on this prompt'); }
  }
  if (name === 'memory-ab') {
    const lines = [];
    for (const arm of ['remember-on', 'remember-off']) {
      const rs = results.filter((r) => r.arm === arm);
      if (!rs.length) continue;
      const ok = rs.filter((r) => r.checks.fixtureOk === true).length;
      const avg = (f) => rs.reduce((s, r) => s + f(r), 0) / rs.length;
      lines.push(`${arm}: success ${ok}/${rs.length}, steps ${avg((r) => r.steps).toFixed(1)}, tokens in ${Math.round(avg((r) => r.inputTokens)).toLocaleString('en-US')} / out ${Math.round(avg((r) => r.outputTokens)).toLocaleString('en-US')}, cost ${usd(avg((r) => r.costUsd))}, time ${(avg((r) => r.wallMs) / 1000).toFixed(0)}s (means)`);
    }
    notes.push(...lines, 'two runs per arm measures noise more than effect: read these as "did anything break", not as a winner');
  }
  return { verdict, notes };
}

/** afford-402 only: would this key's own credit make OpenRouter refuse the full-maximum allowance? */
async function affordPreflight(apiKey, info, spec, runAnyway) {
  let remaining = Infinity;
  try {
    const res = await fetch(KEY_URL, { headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(15_000) });
    const d = (await res.json())?.data;
    if (res.ok && typeof d?.limit_remaining === 'number') remaining = d.limit_remaining;
  } catch { /* unknown stays Infinity: the preflight then says it cannot show a 402 */ }
  const cap = spec.capOverride ?? Math.min(info.maxOutputTokens ?? 32_000, 128_000);
  const reserve = cap * info.prices.outPerToken + 4_000 * info.prices.inPerToken;
  if (remaining > reserve && !runAnyway) {
    return { proceed: false, message: Number.isFinite(remaining)
      ? `this key has about ${usd(remaining)} of credit limit left, which covers the ${usd(reserve)} OpenRouter holds for a ${cap.toLocaleString('en-US')}-token reply: OpenRouter will not answer 402. Use a key whose limit is under ${usd(reserve)}, or pass --run-anyway.`
      : `this key reports no credit limit, so OpenRouter will hold the ${usd(reserve)} reply allowance without complaint: no 402. Give the key a small credit limit (under ${usd(reserve)}), or pass --run-anyway.` };
  }
  return { proceed: true, message: `key limit left ${Number.isFinite(remaining) ? usd(remaining) : 'unknown'}, reply allowance holds ${usd(reserve)}` };
}

async function confirm(label, yes) {
  if (yes) return true;
  if (!process.stdin.isTTY) throw new UsageError(`reasoning-live-check: refusing to spend up to ${label}: stdin is not a terminal, so there is nobody to confirm. Pass --yes if you mean it.`);
  const rl = (await import('readline')).createInterface({ input: process.stdin, output: process.stdout });
  try { return /^y(es)?$/i.test((await new Promise((r) => rl.question(`\nSpend up to ${label}? [y/N] `, r))).trim()); } finally { rl.close(); }
}

async function main(argv) {
  const args = parseArgs(argv);
  if (args.list) { console.log(`Tests: ${TESTS.join(', ')} (or "all"). See the header of test-engine/reasoning-live-check.mjs.`); return 0; }

  // The key must never be in the environment: refuse before anything else, without printing it.
  if (process.env.OPENROUTER_API_KEY) {
    throw new UsageError('reasoning-live-check: OPENROUTER_API_KEY is set in this process\'s environment: refusing to run. The model under test drives a Bash tool whose\n'
      + '  children can read /proc/<pid>/environ of every ancestor, and `delete process.env.X` does not rewrite it.\n'
      + '  Put the key in a file and drop the variable for THIS command only:\n'
      + '    env -u OPENROUTER_API_KEY node test-engine/reasoning-live-check.mjs --test southpark --key-file <path> --out report.json');
  }
  if (!args.test) throw new UsageError('reasoning-live-check: --test <name[,name]|all> is required (see --list).');
  const selected = args.test === 'all' ? [...TESTS] : args.test.split(',').map((s) => s.trim());
  const leakSelftest = selected.includes('selftest-leak');
  if (leakSelftest && !args.dryRun) throw new UsageError('reasoning-live-check: selftest-leak is a dry-run-only check.');
  for (const t of selected) if (![...TESTS, 'selftest-leak'].includes(t)) throw new UsageError(`reasoning-live-check: unknown test "${t}". Known: ${TESTS.join(', ')}.`);
  const maxUsd = args.maxUsd === undefined ? 1.0 : Number(args.maxUsd);
  if (!Number.isFinite(maxUsd) || maxUsd <= 0) throw new UsageError(`reasoning-live-check: --max-usd must be a positive number (got "${args.maxUsd}").`);
  const repeats = args.memoryRepeats === undefined ? 2 : Number(args.memoryRepeats);
  if (!Number.isInteger(repeats) || repeats < 1) throw new UsageError('reasoning-live-check: --memory-repeats must be a whole number >= 1.');
  const timeoutMs = (args.timeout === undefined ? 600 : Number(args.timeout)) * 1000;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new UsageError('reasoning-live-check: --timeout must be a positive number of seconds.');
  if (!args.dryRun && !args.keyFile) throw new UsageError('reasoning-live-check: --key-file <path> is required for a run that spends money (--dry-run needs no key).');
  if (!args.dryRun && !args.out) throw new UsageError('reasoning-live-check: --out <path> is required: a paid run must leave a report behind.');
  if (!fs.existsSync(MODULE)) throw new UsageError(`reasoning-live-check: ${MODULE} does not exist. Build first: npm run build:main`);

  // The key (when there is one) comes from the file; scrub the argv path afterwards, like the evaluator does.
  const apiKey = args.keyFile ? loadApiKey({ keyFile: args.keyFile }) : DRY_PLACEHOLDER_KEY;
  if (args.keyFile) scrubProcessTitle('reasoning-live-check');
  if (leakSelftest && !args.keyFile) throw new UsageError('reasoning-live-check: selftest-leak needs --key-file with a canary string.');

  const lib = await import(pathToFileURL(MODULE).href);
  const rows = await loadCatalogRows(args.catalog);
  const models = lib.chooseModels(rows, { deepseek: args.deepseek, claude: args.claude, opus: args.opus });
  const rowOf = (id) => rows.find((r) => r.id === id);
  console.log(`Mode: ${args.dryRun ? 'DRY RUN (a pretend OpenRouter; nothing is spent)' : 'LIVE (spends real money)'}   cap ${usd(maxUsd)}`);
  console.log('Models');
  for (const [k, v] of Object.entries(models)) console.log(`  ${k}: ${v.id}  (${v.why})`);

  const plans = selected.map((test) => {
    const runs = lib.planRuns(test, models, { memoryRepeats: repeats, timeoutMs });
    const infos = runs.map((spec) => lib.modelInfoFromRow(rowOf(spec.modelId)));
    infos.forEach((info, i) => { if (!info?.prices) throw new UsageError(`reasoning-live-check: ${runs[i].modelId} has no published price, so the cap cannot be enforced.`); });
    return { test, runs, infos, estimates: runs.map((spec, i) => lib.estimateRun(spec, infos[i], maxUsd)) };
  });
  if (!leakSelftest) printPlan(plans, maxUsd);

  if (!args.dryRun) {
    const label = usd(maxUsd);
    if (!(await confirm(label, args.yes))) { console.log('Cancelled: nothing was spawned and nothing was spent.'); return 0; }
  }

  let billedBefore = null;
  if (!args.dryRun) {
    try { billedBefore = await fetchKeyUsage(apiKey); } catch (err) { console.error(`(could not read the key's billed usage before the run, so no cross-check will be shown: ${redactKey(err.message, apiKey)})`); }
  }

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'reasoning-live-home-'));
  const report = { startedAt: new Date().toISOString(), dryRun: args.dryRun, maxUsd, models, tests: [], spentUsd: 0, stoppedByCap: false };
  let spent = 0;
  try {
    for (const plan of plans) {
      const results = []; const skipped = [];
      for (let i = 0; i < plan.runs.length; i++) {
        const spec = plan.runs[i];
        const remaining = maxUsd - spent;
        if (remaining <= 0.0005) { skipped.push(`${spec.arm} #${spec.repeat}: the cap is used up`); report.stoppedByCap = true; continue; }
        if (!args.dryRun && spec.test === 'afford-402') {
          const pre = await affordPreflight(apiKey, plan.infos[i], spec, args.runAnyway);
          console.log(`\n[afford-402] preflight: ${pre.message}`);
          if (!pre.proceed) { skipped.push(`afford-402: ${pre.message}`); continue; }
        }
        console.log(`\n... running ${spec.test} / ${spec.arm}${spec.repeat > 1 ? ` #${spec.repeat}` : ''} on ${spec.modelId}`);
        const { result, error } = await runWorker({ apiKey, dist: DIST, run: { spec, catalogRow: rowOf(spec.modelId), maxUsd: remaining, dryRun: args.dryRun, mockAffordableTokens: 40_960 } }, { apiKey, home, timeoutMs: spec.timeoutMs + 60_000 });
        if (error) { console.error(`  run failed to produce a result: ${error}`); results.push({ test: spec.test, arm: spec.arm, repeat: spec.repeat, modelId: spec.modelId, outcome: 'error', error, verdict: 'fail', notes: [error], requests: [], stopReasons: [], recoveryPaths: [], checks: {}, finalText: '', inputTokens: 0, outputTokens: 0, reasoningTokens: 0, costUsd: 0, costUnreportedRequests: 0, steps: 0, toolCalls: 0, wallMs: 0, dryRun: args.dryRun }); continue; }
        spent += result.costUsd;
        if (result.outcome === 'budget-stop') report.stoppedByCap = true;
        results.push(result);
        printRun(result);
      }
      const summary = summarizeTest(plan.test, results);
      if (skipped.length) { summary.notes.push(...skipped.map((s) => `skipped: ${s}`)); if (summary.verdict === 'pass' && results.length === 0) summary.verdict = 'inconclusive'; }
      console.log(`\n=== ${plan.test}: ${summary.verdict.toUpperCase()}`);
      for (const n of summary.notes) console.log(`    ${n}`);
      report.tests.push({ name: plan.test, verdict: summary.verdict, notes: summary.notes, runs: results });
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
  report.spentUsd = spent;
  if (!args.dryRun && billedBefore !== null) {
    try { report.billedByKeyUsd = (await fetchKeyUsage(apiKey)) - billedBefore; } catch { /* cross-check only */ }
  }
  console.log(`\nSpent ${usd(spent)} of ${usd(maxUsd)}${args.dryRun ? ' (mock figures: nothing was charged)' : ' by provider-reported cost'}.`);
  if (report.billedByKeyUsd !== undefined) console.log(`The key's own billed usage rose by ${usd(report.billedByKeyUsd)} over the run (it can lag a little behind).`);
  if (args.out) {
    fs.writeFileSync(args.out, JSON.stringify(report, null, 2), { mode: 0o600 });
    console.log(`Report: ${args.out}`);
  }
  if (report.tests.some((t) => t.verdict === 'fail')) return 1;
  return report.stoppedByCap ? 3 : 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (err) => {
    if (err instanceof UsageError) { console.error(err.message); process.exit(2); }
    console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
    process.exit(1);
  });
}
export { parseArgs, summarizeTest };
