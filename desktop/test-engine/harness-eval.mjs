#!/usr/bin/env node
// Orchestrator for the harness evaluator.
//   node test-engine/harness-eval.mjs --plan <file> --dry-run          # free, no key
//   node test-engine/harness-eval.mjs --plan <file> --key-file <path> --max-spend 5
// Flags: --plan <file> (required) · --key-file <path> (required to spend) · --dry-run · --yes ·
//        --max-spend <usd> · --timeout <seconds> · --only <cellId> · --repeats <n>
// Exit codes: 0 every cell ran · 2 usage/config error · 3 stopped early (cap).
// THIS TOOL SPENDS REAL MONEY: validate everything, print the grid and the estimate, and only then ask
// and read the key. The key arrives by file, never by environment variable (see loadApiKey).
// Grader-side modules load through graderRoot() (this checkout), never cell.dist: only the harness
// under test varies per cell, or a comparison would also compare two graders.
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { spawn, execFileSync } from 'child_process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(HERE, '..');
const WORKER = path.join(HERE, 'harness-eval-worker.mjs');
/** The model roster, shared with review-harness.mjs. A plan's `models` are its LABELS. */
const ROSTER_FILE = path.join(HERE, 'review-roster.json');

/** paths.js defines where graders come from, so it alone is located by hand. */
const PATHS_BOOTSTRAP = path.join(DESKTOP, 'dist/main/harness/eval/paths.js');

let gradersPromise = null;

/** Load the grader-side modules once. Throws, naming `npm run build:main`, if dist/ is not built. */
function loadGraders() {
  if (!gradersPromise) {
    gradersPromise = (async () => {
      try {
        return await importGraders();
      } catch (err) {
        // Only this error code means "not built": no other failure gets a guessed cause.
        if (err && err.code === 'ERR_MODULE_NOT_FOUND') {
          throw new Error(
            `${err.message}\n\n`
            + 'harness-eval: the graders (matrix, the case registry, the roster loader) are loaded from this '
            + `checkout's own compiled output, which does not look built. Run \`npm run build:main\` in `
            + `${DESKTOP} first, then re-run this command.`,
          );
        }
        throw err;
      }
    })();
  }
  return gradersPromise;
}

async function importGraders() {
  // Node's ESM loader takes only file:// URLs for absolute paths; a bare Windows path throws.
  const { graderRoot, harnessRoot } = await import(pathToFileURL(PATHS_BOOTSTRAP).href);
  const root = graderRoot({ dist: '(ignored — graderRoot never reads its argument)' });
  const load = (rel) => import(pathToFileURL(path.join(root, rel)).href);
  const [matrix, cases, battery, estimate, judge, report, runFacts, factory] = await Promise.all([
    load('main/harness/eval/matrix.js'),
    load('main/harness/eval/cases/index.js'),
    load('main/harness/eval/battery.js'),
    // The estimate is what a human agrees to, so it never comes from the build under test.
    load('main/harness/eval/estimate.js'),
    // Graders too, including the judge's own model factory.
    load('main/harness/eval/judge.js'),
    load('main/harness/eval/report.js'),
    load('main/harness/eval/run-facts.js'),
    load('main/harness/eval/openrouter-factory.js'),
  ]);
  return {
    graderRoot,
    harnessRoot,
    validatePlan: matrix.validatePlan,
    expandPlan: matrix.expandPlan,
    cellFilename: matrix.cellFilename,
    planFilenameSlug: matrix.planFilenameSlug,
    allCaseIds: cases.allCaseIds,
    getCase: cases.getCase,
    roster: battery.loadRoster(ROSTER_FILE),
    estimateCells: estimate.estimateCells,
    parsePriceCatalog: estimate.parsePriceCatalog,
    formatUsd: estimate.formatUsd,
    // The judge's share of the bill is not in the per-cell figure.
    judgeCostLines: estimate.judgeCostLines,
    judgeRun: judge.judgeRun,
    renderReport: report.renderReport,
    collectRunFacts: runFacts.collectRunFacts,
    makeOpenRouterFactory: factory.makeOpenRouterFactory,
  };
}

/** The commit and dirtiness of the harness, for the report. Git failures degrade to 'unknown'. */
function resolveBuildSha(cwd) {
  try {
    const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString().trim();
    const dirty = execFileSync('git', ['status', '--porcelain'], { cwd, stdio: ['ignore', 'pipe', 'ignore'] })
      .toString().trim().length > 0;
    return dirty ? `${sha}+dirty` : sha;
  } catch {
    return 'unknown';
  }
}

function parseArgs(argv) {
  const flagValue = (name) => {
    const i = argv.indexOf(name);
    if (i === -1) return undefined;
    const value = argv[i + 1];
    // Without this, `--plan --dry-run` would read "--dry-run" as a filename.
    if (value === undefined) {
      throw new Error(`harness-eval: ${name} needs a value, but nothing followed it.`);
    }
    if (value.startsWith('--')) {
      throw new Error(`harness-eval: ${name} needs a value, but the next argument is the flag "${value}" — ${name} was given no value.`);
    }
    return value;
  };
  return {
    dryRun: argv.includes('--dry-run'),
    confirmed: argv.includes('--yes'),
    planPath: flagValue('--plan'),
    maxSpend: flagValue('--max-spend'),
    only: flagValue('--only'),
    repeatsFlag: flagValue('--repeats'),
    keyFile: flagValue('--key-file'),
    // Per-cell backstop, in seconds.
    timeoutFlag: flagValue('--timeout'),
  };
}

/**
 * Read the OpenRouter key from a FILE, and refuse to run if it is in this process's environment.
 * The model under test drives a Bash tool, so its commands are descendants of this process and can
 * read /proc/<pid>/environ and `ps eww`. That region is written at exec: `delete process.env.X` does
 * not rewrite it, so there is nothing to do but refuse. The heap has no such mirror (a same-uid
 * debugger can still read it when ptrace_scope is 0), and the file path in argv is not a secret.
 * @param {{ keyFile?: string, env?: NodeJS.ProcessEnv }} opts
 * @returns {string} the trimmed key
 */
function loadApiKey({ keyFile, env = process.env } = {}) {
  if (env.OPENROUTER_API_KEY) {
    throw new Error(
      'harness-eval: OPENROUTER_API_KEY is set in this process\'s environment — refusing to run.\n'
      + '  The model under test drives a Bash tool whose subprocesses are descendants of this process, and a\n'
      + '  descendant can read /proc/<pid>/environ and `ps eww` for every ancestor. That region is written once at\n'
      + '  exec and is NOT rewritten by `delete process.env.X` (unsetenv only edits the in-heap copy), so the key is\n'
      + '  already readable and nothing this program does can un-leak it.\n'
      // `env -u` drops the variable for this command only; `unset` would strip the whole shell.
      + '  Fix: put the key in a file and pass --key-file, and drop the variable for THIS command only:\n'
      + '    printf %s "sk-or-v1-..." > ~/.openrouter-key && chmod 600 ~/.openrouter-key\n'
      + '    env -u OPENROUTER_API_KEY node test-engine/harness-eval.mjs --plan <file> --key-file ~/.openrouter-key',
    );
  }
  if (!keyFile) {
    throw new Error(
      'harness-eval: --key-file <path> is required for a run that spends money (--dry-run needs no key at all).\n'
      + '  The file must contain the OpenRouter key and nothing else. It is read as a file rather than an\n'
      + '  environment variable because an inherited env var is readable at /proc/<pid>/environ by every\n'
      + '  descendant of this process — including the Bash tool the model under test drives.',
    );
  }
  let raw;
  try {
    raw = fs.readFileSync(keyFile, 'utf8');
  } catch (err) {
    // Report the real error, never a guess at which cause it was.
    throw new Error(`harness-eval: could not read --key-file "${keyFile}": ${err.message}`);
  }
  const key = raw.trim();
  if (!key) {
    throw new Error(`harness-eval: --key-file "${keyFile}" is empty (or only whitespace) — there is no key in it.`);
  }
  if (/\s/.test(key)) {
    // An `export KEY=...` line would otherwise be sent verbatim and come back as an opaque 401.
    throw new Error(
      `harness-eval: --key-file "${keyFile}" contains whitespace inside the key, so it is not a bare key. `
      + 'The file must hold the key alone — not a shell `export` line, not JSON.',
    );
  }
  // Advisory only: a readable key file is the operator's call.
  try {
    const mode = fs.statSync(keyFile).mode;
    if ((mode & 0o077) && process.platform !== 'win32') {
      console.error(`harness-eval: warning — ${keyFile} is readable by other users (mode ${(mode & 0o777).toString(8)}). chmod 600 it.`);
    }
  } catch { /* stat failing is not a reason to refuse a key we already read */ }
  return key;
}

/**
 * Overwrite argv so `ps` and /proc/<pid>/cmdline stop naming the key file, which the model's Bash
 * tool (same uid) could then read. Removes the signpost only: the file is still readable.
 * Best-effort: a no-op where the platform does not support it.
 */
function scrubProcessTitle(label) {
  try {
    process.title = label;
  } catch { /* observability nicety, never a reason to fail a run */ }
}

/**
 * @typedef {import('../src/main/harness/eval/matrix').Cell} Cell
 */

/**
 * The build arm when a plan names none. An absolute path resolved here, because a relative dist
 * resolves against the worker's cwd and would test whichever build you were standing in.
 */
const CURRENT_BUILD = { id: 'current', dist: path.join(DESKTOP, 'dist') };

/** For the `--repeats` flag; the plan's own `repeats` is validatePlan's business. */
function isPositiveInteger(value) {
  return Number.isInteger(value) && value >= 1;
}

/**
 * Read, parse and validate a plan. No shape checks of its own: validatePlan is the one validator.
 * Throws rather than exiting, so tests can reach it.
 */
async function readPlanFile(filePath) {
  const { validatePlan, allCaseIds, roster } = await loadGraders();
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(`harness-eval: could not read plan "${filePath}": ${err.message}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new Error(`harness-eval: plan "${filePath}" is not valid JSON: ${err.message}`);
  }
  let plan;
  try {
    plan = validatePlan(parsed, allCaseIds(), roster.map((entry) => entry.label));
  } catch (err) {
    throw new Error(`harness-eval: plan "${filePath}" is invalid: ${err.message}`);
  }

  // Relative to the plan file, not the cwd, so a plan tests the same build from anywhere.
  const planDir = path.dirname(path.resolve(filePath));
  return {
    ...plan,
    builds: plan.builds && plan.builds.length
      ? plan.builds.map((build) => ({ ...build, dist: path.resolve(planDir, build.dist) }))
      : [CURRENT_BUILD],
  };
}

/**
 * Read every instruction arm's file, keyed by arm id. Relative to the plan file, not the cwd.
 * All failures happen here, before anything is spawned or spent.
 * @param {{ instructions: { id: string, file: string | null }[] }} plan
 * @param {string} planPath  the plan file, as given on the command line
 * @returns {Map<string, string | null>} arm id → its text (null = baseline arm)
 */
function loadInstructionTexts(plan, planPath) {
  const planDir = path.dirname(path.resolve(planPath));
  const byArmId = new Map();
  // normalized text → first arm id, so a collision can name both.
  const firstArmWithText = new Map();

  for (const arm of plan.instructions) {
    // null is the deliberate no-instructions baseline.
    if (arm.file === null || arm.file === undefined) {
      byArmId.set(arm.id, null);
      continue;
    }
    const abs = path.resolve(planDir, arm.file);
    let text;
    try {
      text = fs.readFileSync(abs, 'utf8');
    } catch (err) {
      throw new Error(
        `harness-eval: instruction arm "${arm.id}" declares "${arm.file}", which could not be read at ${abs}: `
        + `${err.message}\n`
        + '  Instruction paths are resolved against the plan file\'s own directory, not the working directory.\n'
        + '  Refusing to start: nothing has been spawned and nothing has been spent.',
      );
    }
    // An empty file is the baseline under another name: two identical arms, billed as a comparison.
    if (!text.trim()) {
      throw new Error(
        `harness-eval: instruction arm "${arm.id}" declares "${arm.file}" (${abs}), but that file is empty `
        + `(${text.length} character(s), all whitespace). An arm with no instructions in it is the same condition as `
        + '"file": null — the no-instructions baseline — so running it would bill a comparison between two arms that '
        + 'are in fact identical. Either point the arm at the real file, or delete the arm and let the baseline be the baseline.',
      );
    }
    // Two paths with the same text are one arm run twice. Line endings are normalized first: a copy
    // that came back CRLF and was never edited must still collide.
    const key = text.replace(/\r\n/g, '\n').trim();
    const twin = firstArmWithText.get(key);
    if (twin !== undefined) {
      throw new Error(
        `harness-eval: instruction arms "${twin}" and "${arm.id}" resolve to the SAME instructions text, so they are `
        + 'not a comparison — they are one arm run twice, billed and reported as two. '
        + `("${arm.id}" reads ${abs}.) Either point one of them at different instructions, or delete it.`,
      );
    }
    firstArmWithText.set(key, arm.id);
    byArmId.set(arm.id, text);
  }
  return byArmId;
}

/** matrix.js also checks every cell's filename is distinct, so never re-implement expansion here. */
async function expandPlanFile(plan) {
  const { expandPlan } = await loadGraders();
  return expandPlan(plan);
}

/** Never build a filename from cell.id: it holds `|` and spaces. cellFilename is Windows-safe. */
async function cellResultPath(runDir, cell) {
  const { cellFilename } = await loadGraders();
  return path.join(runDir, `${cellFilename(cell)}.json`);
}

/** Grades go beside the transcript, never into it: rewriting a paid transcript could lose it. */
async function cellGradePath(runDir, cell) {
  const { cellFilename } = await loadGraders();
  return path.join(runDir, `${cellFilename(cell)}.grades.json`);
}

/**
 * Grade one finished cell: mechanical checks, then the judge. Runs AFTER the transcript is on disk.
 * Nothing here may stop the matrix: every failure becomes a sentence in the report.
 * @returns {Promise<import('../src/main/harness/eval/report').CellResult>}
 */
async function gradeCell(cell, result, { apiKey, judgeModelId, runDir }) {
  const entry = { cell, run: result.run ?? null, error: result.error, timedOut: result.timedOut };
  // No run: still a report row, carrying its error.
  if (!result.run) return entry;

  try {
    const { getCase, judgeRun, collectRunFacts, makeOpenRouterFactory } = await loadGraders();
    const caseBody = getCase(cell.caseId);
    // Checks before facts: collectRunFacts can throw, and the report must not then claim that the
    // case declares no checks.
    entry.checks = caseBody.expect.map((check) => {
      try {
        return check.run(result.run);
      } catch (err) {
        // 'never-ran', not 'failed': a broken checker is not the model's failure.
        return { id: check.id, state: 'never-ran', detail: `This check could not be evaluated: ${errText(err)}` };
      }
    });
    entry.facts = collectRunFacts(result.run, caseBody.minToolCalls);
    entry.judge = await judgeRun(
      result.run,
      caseBody.rubric,
      judgeModelId ? { modelId: judgeModelId, factory: makeOpenRouterFactory(apiKey, judgeModelId) } : null,
      entry.checks,
    );
    const gradeFile = await cellGradePath(runDir, cell);
    fs.writeFileSync(gradeFile, JSON.stringify({
      cellId: cell.id, checks: entry.checks, judge: entry.judge,
    }, null, 2));
  } catch (err) {
    entry.gradingError = redactKey(errText(err), apiKey);
  }
  return entry;
}

/**
 * Where per-cell results land. Falls back to inside the checkout when there is no workspace
 * beside it (CI).
 */
function resolveRunsDir() {
  const stamp = new Date().toISOString().slice(0, 10);
  // Tests set this so they never write into, or fight over, the real workspace.
  const override = process.env.YOUCODED_EVAL_RUNS_DIR;
  if (override) return { dir: path.join(override, stamp), inWorkspace: false };
  const marker = 'docs/active/investigations';
  let candidate = DESKTOP;
  for (let i = 0; i < 6; i++) {
    candidate = path.resolve(candidate, '..');
    if (fs.existsSync(path.join(candidate, marker))) {
      return { dir: path.join(candidate, marker, 'harness-eval-runs', stamp), inWorkspace: true };
    }
  }
  return { dir: path.join(DESKTOP, 'test-engine/harness-eval-runs', stamp), inWorkspace: false };
}


/**
 * Print the plan header and the cells. Every line comes from `cells`, not `plan`, so --only never
 * advertises work that will not run.
 */
async function printGrid(plan, cells) {
  const uniq = (values) => [...new Set(values)];
  console.log(`Plan: ${plan.name}`);
  console.log(`Cases: ${uniq(cells.map((c) => c.caseId)).join(', ')}`);
  console.log(`Instructions: ${uniq(cells.map((c) => c.instructionsId)).join(', ')}`);
  console.log(`Models: ${uniq(cells.map((c) => c.model)).join(', ')}`);
  console.log(`Builds: ${uniq(cells.map((c) => c.buildId)).join(', ')}`);
  // Count distinct repeats: they are numbered from 0, and --only can leave one.
  console.log(`Repeats: ${uniq(cells.map((c) => c.repeat)).length}`);

  const runs = resolveRunsDir();
  console.log(`Results: ${runs.dir}`);
  if (!runs.inWorkspace) {
    console.log('  (no youcoded-dev workspace found beside this checkout — falling back to the checkout itself)');
  }
  console.log(`  e.g. ${path.basename(await cellResultPath(runs.dir, cells[0]))} (one file per cell)`);

  console.log(`\n${cells.length} cell${cells.length === 1 ? '' : 's'}:`);
  const header = ['case', 'instructions', 'model', 'build', 'repeat'];
  const widths = header.map((h, i) => Math.max(
    h.length,
    ...cells.map((c) => String([c.caseId, c.instructionsId, c.model, c.buildId, c.repeat][i]).length),
  ));
  console.log('  ' + header.map((h, i) => h.padEnd(widths[i])).join('  '));
  for (const c of cells) {
    console.log('  ' + [c.caseId, c.instructionsId, c.model, c.buildId, c.repeat]
      .map((v, i) => String(v).padEnd(widths[i])).join('  '));
  }
}

/**
 * The worker gets an ALLOWLISTED environment: the model's Bash tool inherits it and everything it
 * prints is saved, so a whole shell's secrets would land in a transcript. To give a tool a
 * variable, add it here.
 */
const WORKER_ENV_ALLOWLIST = [
  // Command resolution for `which` and every Bash command.
  'PATH',
  'PATHEXT', // which.sync on Windows: which extensions count as executable
  // os.homedir(): git, ssh and shell rc files.
  'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
  // os.tmpdir(): case fixtures are made there.
  'TMPDIR', 'TEMP', 'TMP',
  // Without a UTF-8 locale, tool output comes back mangled and the model is graded on garbage.
  'LANG', 'LC_ALL', 'LC_CTYPE',
  // Needed behind a TLS-intercepting CA.
  'NODE_EXTRA_CA_CERTS',
  // The one variable the harness itself reads (bash.ts).
  'CLAUDE_CODE_GIT_BASH_PATH',
  // Windows cannot spawn a shell without these.
  'SystemRoot', 'SystemDrive', 'windir', 'COMSPEC', 'PSModulePath',
  'LOCALAPPDATA', 'APPDATA', 'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432',
];
// Deliberately not forwarded: proxy variables (nothing reads them) and NODE_OPTIONS (injects flags).

/** Case-insensitive, because Windows says `Path`: a miss would show as "command not found" results. */
function workerEnv() {
  const byLower = new Map();
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) byLower.set(k.toLowerCase(), [k, v]);
  }
  const out = {};
  for (const name of WORKER_ENV_ALLOWLIST) {
    const hit = byLower.get(name.toLowerCase());
    if (hit) out[hit[0]] = hit[1];
  }
  return out;
}

/** Split/join, not RegExp: a key may hold metacharacters. A falsy key is a no-op. */
function redactKey(text, apiKey) {
  return apiKey ? text.split(apiKey).join('[REDACTED credential]') : text;
}

/**
 * Per-cell backstop for what the in-run deadline cannot see (a hung socket, a wedged worker).
 * Must stay above that deadline (20 minutes plus wrap-up), or it kills paid runs that would finish.
 */
const DEFAULT_CELL_TIMEOUT_MS = 1_800_000;

/** SIGTERM, then SIGKILL: a worker wedged in native code can ignore the first. */
const KILL_GRACE_MS = 5_000;

/**
 * Run one cell in its own worker process (two builds of HarnessSession cannot share one) and
 * resolve with its result. Throws, before anything is spent, on a cell it will not run.
 * The config, key included, goes over stdin: the worker's argv and environment are readable by the
 * model's Bash tool.
 * @param {Cell} cell
 * @param {{ apiKey: string, instructionsText?: string, timeoutMs?: number }} opts
 * @returns {Promise<{ cellId: string, run: unknown, error?: string, timedOut?: boolean }>}
 */
async function runCell(cell, { apiKey, instructionsText, timeoutMs = DEFAULT_CELL_TIMEOUT_MS }) {
  if (!apiKey) {
    throw new Error(`harness-eval: cell "${cell.id}" cannot run — no OpenRouter API key was supplied to runCell().`);
  }
  // No fallback: a cell without a dist would run this checkout and be reported as another build.
  if (typeof cell.dist !== 'string' || !cell.dist) {
    throw new Error(`harness-eval: cell "${cell.id}" (build arm "${cell.buildId}") has no "dist" — refusing to run, because defaulting it would run this checkout's own build while the report claims build "${cell.buildId}".`);
  }
  // A relative dist resolves against the worker's cwd, silently testing a different build.
  if (!path.isAbsolute(cell.dist)) {
    throw new Error(
      `harness-eval: cell "${cell.id}" (build arm "${cell.buildId}") has a RELATIVE "dist" ("${cell.dist}") — `
      + 'refusing to run. The worker resolves the harness under test against the working directory it inherits, so '
      + 'a relative dist means the same plan tests a different build depending on where the command was typed. '
      + 'Build dists must be absolute; a plan file\'s relative dist is made absolute against the plan file itself '
      + 'by readPlanFile().',
    );
  }
  const { harnessRoot, getCase, roster } = await loadGraders();
  // An absent prompt makes runCase run the default battery, billed under this case's name.
  const caseBody = getCase(cell.caseId);
  if (typeof caseBody.prompt !== 'string' || !caseBody.prompt) {
    throw new Error(
      `harness-eval: cell "${cell.id}" cannot run — case "${cell.caseId}" is registered with an empty prompt. `
      + `Running it would silently execute the default battery prompt and bill it as case "${cell.caseId}".`,
    );
  }
  // An arm with a file but no text would be identical to every other arm. main() resolves them;
  // this covers direct callers.
  if (cell.instructionsFile && (typeof instructionsText !== 'string' || !instructionsText)) {
    throw new Error(
      `harness-eval: cell "${cell.id}" cannot run — instruction arm "${cell.instructionsId}" declares a file `
      + `("${cell.instructionsFile}") but no instruction text was supplied for it. The caller must resolve the arm's file `
      + `first (loadInstructionTexts does this for every arm in the plan); running without it would send a config identical `
      + `to every other arm's, so the arms would be one repeated task billed and reported as an instructions comparison.`,
    );
  }
  // `cell.model` is a roster label, not an OpenRouter model id.
  const entry = roster.find((r) => r.label === cell.model);
  if (!entry) {
    throw new Error(
      `harness-eval: cell "${cell.id}" names model "${cell.model}", which is not a label in ${ROSTER_FILE}. `
      + `Known labels: ${roster.map((r) => r.label).join(', ')}.`,
    );
  }
  const config = {
    cellId: cell.id,
    // The key travels only in this config, over stdin.
    apiKey,
    // For the worker's errors and saved results.
    caseId: cell.caseId,
    instructionsId: cell.instructionsId,
    dist: harnessRoot(cell),
    // The label names it in reports; the id is what gets billed.
    modelId: entry.modelId,
    label: entry.label,
    prompt: caseBody.prompt,
    wrapUpPrompt: caseBody.wrapUpPrompt,
    // From the roster: a context length set too high 400s mid-run.
    contextLength: entry.contextLength,
    instructions: instructionsText,
    // So the worker can refuse an unresolved arm too.
    instructionsFile: cell.instructionsFile ?? null,
  };
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [WORKER], {
      // The config goes to stdin, which has no /proc mirror. argv and environment do, and deleting a
      // variable in the worker does not remove it from there. stderr is piped (and mirrored) so a
      // failure is reported in the worker's own words.
      stdio: ['pipe', 'pipe', 'pipe'],
      env: workerEnv(),
    });
    // EPIPE if the worker died first: 'close' reports the real reason.
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(config));
    // Decode on the stream: a character split across chunks would corrupt a paid transcript's JSON.
    child.stdout.setEncoding('utf8');
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => { stderr += chunk; process.stderr.write(chunk); });

    // `resolve` is first-wins, so the later 'close' cannot replace this with "killed by SIGKILL".
    let timedOut = false;
    const killTimer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
      const hardKill = setTimeout(() => child.kill('SIGKILL'), KILL_GRACE_MS);
      // Not unref'd: a worker that ignores SIGTERM must still get the SIGKILL.
      child.on('close', () => clearTimeout(hardKill));
      resolve({
        cellId: cell.id,
        run: null,
        timedOut: true,
        error:
          `worker exceeded the per-cell timeout of ${Math.round(timeoutMs / 1000)}s and was killed. `
          + 'The tokens this cell had already consumed are spent; nothing was produced. '
          + `Raise it with --timeout <seconds> if this model is legitimately slower than that.`
          + (stderr.trim() ? ` Last worker stderr: ${redactKey(stderr.trim().slice(-2000), apiKey)}` : ''),
      });
    }, timeoutMs);

    child.on('error', (err) => {
      clearTimeout(killTimer);
      resolve({ cellId: cell.id, run: null, error: `could not spawn worker: ${err.message}` });
    });
    child.on('close', (code, signal) => {
      clearTimeout(killTimer);
      // Our own SIGTERM must not overwrite the timeout result.
      if (timedOut) return;
      if (code !== 0) {
        // The worker's own words, tail-capped (the reason is at the end). Redacted, because this text is
        // written into a transcript and an unexpected throw could carry the key.
        const tail = redactKey(stderr.trim().slice(-2000), apiKey);
        const how = code === null ? `was killed by ${signal}` : `exited ${code}`;
        resolve({
          cellId: cell.id,
          run: null,
          error: tail ? `worker ${how}: ${tail}` : `worker ${how} without writing anything to stderr`,
        });
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch (err) {
        resolve({ cellId: cell.id, run: null, error: `worker produced non-JSON stdout: ${err.message}` });
      }
    });
  });
}

const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models';
const OPENROUTER_KEY_URL = 'https://openrouter.ai/api/v1/key';
/** Metadata calls: better unpriced than a CLI that seems hung. */
const CATALOG_TIMEOUT_MS = 15_000;

/**
 * The public OpenRouter catalog (no key needed, so --dry-run has real prices), mapped to roster
 * labels. Failure is not fatal: every model reads as unpriced. The judge is looked up by model id,
 * since it need not be on the roster.
 * @returns {Promise<{ prices: Record<string, {inputPerM:number,outputPerM:number}>, judgePrice: {inputPerM:number,outputPerM:number}|null, error?: string }>}
 */
async function fetchPrices(roster, parsePriceCatalog, judgeModelId) {
  let byModelId;
  try {
    const res = await fetch(OPENROUTER_MODELS_URL, { signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS) });
    if (!res.ok) {
      const body = (await res.text().catch(() => '')).slice(0, 300);
      return { prices: {}, judgePrice: null, error: `GET ${OPENROUTER_MODELS_URL} returned HTTP ${res.status} ${res.statusText}${body ? `: ${body}` : ''}` };
    }
    byModelId = parsePriceCatalog(await res.json());
  } catch (err) {
    // Report the real fetch error, never a guess at why.
    return { prices: {}, judgePrice: null, error: `GET ${OPENROUTER_MODELS_URL} failed: ${err.message}` };
  }
  const prices = {};
  for (const entry of roster) {
    if (byModelId[entry.modelId]) prices[entry.label] = byModelId[entry.modelId];
  }
  return { prices, judgePrice: (judgeModelId && byModelId[judgeModelId]) || null };
}

/**
 * Print the figure a human is about to agree to, with everything that could make it wrong,
 * including the judge, which is not in the total.
 */
/**
 * One run per arm cannot separate a real difference from noise (judged items swing 2-3 points
 * between identical runs), so say so before the money is spent. A warning, not a refusal.
 */
function comparisonNoiseWarning(plan, cells) {
  const armCount = new Set(cells.map((c) => c.buildId)).size;
  const repeats = plan.repeats ?? 1;
  if (armCount < 2 || repeats > 1) return null;
  return [
    `  ! This plan compares ${armCount} build arms with ONE run each, so it cannot tell a real`,
    '    difference from run-to-run noise. Measured 2026-09-05: the same build, case, model and',
    '    judge moved 2-3 points on judged items between two runs — the size of most effects.',
    '    Add --repeats <n> (or "repeats" in the plan) before reading any gap as a finding.',
  ].join('\n');
}

function printEstimate(estimate, cells, {
  fetchError, formatUsd, judgeCostLines, judgeModelId, judgePrice,
}) {
  console.log('\nEstimated cost');
  const width = Math.max(...estimate.perCell.map((c) => c.cellId.length), 4);
  for (const row of estimate.perCell) {
    console.log(`  ${row.cellId.padEnd(width)}  ${row.usd === null ? '  (no price)' : formatUsd(row.usd).padStart(11)}`);
  }
  const pricedCount = estimate.perCell.filter((c) => c.usd !== null).length;
  // "$0.00" for "nothing could be priced" would read as free.
  console.log(`  ${'TOTAL'.padEnd(width)}  ${pricedCount === 0 ? '  UNKNOWN — nothing could be priced' : formatUsd(estimate.totalUsd).padStart(11)}`
    + (pricedCount === 0 || pricedCount === cells.length ? '' : `   — for ${pricedCount} of ${cells.length} cells only`));

  if (fetchError) {
    console.log(`\n  ! Prices could not be fetched, so NOTHING below is priced: ${fetchError}`);
  }
  if (estimate.unpriced.length) {
    console.log(`  ! No price for: ${estimate.unpriced.join(', ')} — these cells are NOT in the total above.`);
    console.log('    They are not free. Treat the total as a floor.');
  }
  if (estimate.unmeasured.length) {
    console.log(`  ! No measured token count for: ${estimate.unmeasured.join(', ')} — priced from the worst measured run,`);
    console.log('    so those rows read HIGH rather than low.');
  }
  // A battery-priced row (several times high for a short case) is not a measurement of its case.
  if (estimate.batteryPriced.length) {
    console.log(`  ! Priced from the whole-BATTERY table, not from this case: ${estimate.batteryPriced.join(', ')}`);
    console.log('    These are short cases costing a fraction of a 40-63-tool-call battery run — treat these rows as HIGH.');
  }
  // The judge line always prints, "no judge" included.
  console.log('');
  for (const line of judgeCostLines({ modelId: judgeModelId ?? null, maxCalls: cells.length, price: judgePrice ?? null })) {
    console.log(`  ${line}`);
  }
  console.log('\n  Basis: rows not listed above (as unpriced/unmeasured/battery-priced) are priced from a measurement of');
  console.log('  that exact case on that exact model. A model that loops on a real run costs more than any of this.');
  console.log('  Calibration: each finished cell reports what OpenRouter itself billed for it ("provider billed"');
  console.log('  on its Run facts line in the report). Compare that against the row above to see which way this');
  console.log('  estimate errs. Use --max-spend if the number matters.');
}

/** Block until a human types y. Without a terminal, refuse: no answer never means spend. */
async function confirmSpend(totalLabel) {
  if (!process.stdin.isTTY) {
    throw new Error(
      `harness-eval: refusing to spend ${totalLabel} — stdin is not a terminal, so there is nobody to confirm. `
      + 'Pass --yes if you really mean to run this unattended.',
    );
  }
  const readline = await import('readline');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await new Promise((res) => rl.question(`\nSpend up to ${totalLabel}? [y/N] `, res));
    return answer.trim().toLowerCase() === 'y' || answer.trim().toLowerCase() === 'yes';
  } finally {
    rl.close();
  }
}

/**
 * What OpenRouter has actually billed this key. A looping model is what no estimate predicts.
 * Throws on any failure: a cap that cannot measure spend is not a cap.
 */
async function fetchKeyUsage(apiKey) {
  let res;
  try {
    res = await fetch(OPENROUTER_KEY_URL, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(`GET ${OPENROUTER_KEY_URL} failed: ${err.message}`);
  }
  if (!res.ok) {
    const body = redactKey((await res.text().catch(() => '')).slice(0, 300), apiKey);
    throw new Error(`GET ${OPENROUTER_KEY_URL} returned HTTP ${res.status} ${res.statusText}${body ? `: ${body}` : ''}`);
  }
  let body;
  try {
    body = await res.json();
  } catch (err) {
    throw new Error(`GET ${OPENROUTER_KEY_URL} returned a body that is not JSON: ${err.message}`);
  }
  const usage = body?.data?.usage;
  if (typeof usage !== 'number' || !Number.isFinite(usage)) {
    // A changed response shape must not read as $0 spent.
    throw new Error(
      `${OPENROUTER_KEY_URL} did not report a numeric data.usage (got ${JSON.stringify(usage)}). `
      + 'Refusing to treat that as zero spend.',
    );
  }
  return usage;
}

/** A rejection may not be an Error, and `.message` would then be `undefined`. */
function errText(err) {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Run the matrix, stopping if the cap trips. Checked between cells, never during one (a killed
 * cell costs the same and yields nothing), so it can overshoot by one cell.
 * Only the baseline usage read rejects, tagged `err.beforeFirstCell`: the one case where "nothing
 * was spent" is true. Everything later returns `results`, `skipped` and a `stopReason`.
 * @returns {Promise<{ results: unknown[], skipped: Cell[], stopReason?: string }>}
 */
async function runMatrix(cells, { runOne, readUsage, maxSpendUsd, onResult }) {
  const capped = typeof maxSpendUsd === 'number';
  let baseline = 0;
  if (capped) {
    // No baseline means no cap: stop rather than run uncapped.
    try {
      baseline = await readUsage();
    } catch (err) {
      // The only failure after which nothing was spent.
      const tagged = err instanceof Error ? err : new Error(String(err));
      tagged.beforeFirstCell = true;
      throw tagged;
    }
  }

  const results = [];
  for (let i = 0; i < cells.length; i++) {
    const cell = cells[i];
    console.log(`\n[${i + 1}/${cells.length}] ${cell.id}`);
    // runCell throws for cells it refuses, possibly after earlier cells were billed. All its throws
    // precede the spawn, so this cell counts as never run.
    let result;
    try {
      result = await runOne(cell);
    } catch (err) {
      return {
        results,
        skipped: cells.slice(i),
        stopReason: `cell "${cell.id}" could not be started, so the matrix stopped there: ${errText(err)}`,
      };
    }
    results.push(result);
    if (onResult) {
      // A write failure does not undo a billed cell: it stays in `results`.
      try {
        await onResult(cell, result);
      } catch (err) {
        return {
          results,
          skipped: cells.slice(i + 1),
          stopReason:
            `cell "${cell.id}" ran, but its result could not be written to disk, so the matrix stopped rather than `
            + `spending more money it could not record: ${errText(err)}`,
        };
      }
    }

    if (!capped || i === cells.length - 1) continue;

    let spent;
    try {
      spent = (await readUsage()) - baseline;
    } catch (err) {
      return {
        results,
        skipped: cells.slice(i + 1),
        stopReason: `could not read OpenRouter usage to enforce --max-spend, so the run stopped rather than continuing uncapped: ${err.message}`,
      };
    }
    console.log(`  spent so far: $${spent.toFixed(4)} of $${maxSpendUsd.toFixed(2)}`);
    if (spent >= maxSpendUsd) {
      return {
        results,
        skipped: cells.slice(i + 1),
        stopReason:
          `--max-spend $${maxSpendUsd.toFixed(2)} reached: OpenRouter reports $${spent.toFixed(4)} billed to this key `
          + `since the run started. Stopped after ${i + 1} of ${cells.length} cells. `
          + '(The cap is checked BETWEEN cells and never interrupts one, so the last cell may have carried the total past the cap.)',
      };
    }
  }
  return { results, skipped: [] };
}

async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs(argv);
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }
  const { dryRun, confirmed, planPath, maxSpend, only, repeatsFlag, keyFile, timeoutFlag } = parsed;

  if (!planPath) {
    console.error('harness-eval: --plan <file> is required.');
    console.error('Usage: node test-engine/harness-eval.mjs --plan <file> --key-file <path>');
    console.error('       [--dry-run] [--yes] [--max-spend <usd>] [--timeout <seconds>] [--only <cellId>] [--repeats <n>]');
    process.exit(2);
  }

  // Checked before the plan is read, so a typo is a usage error, not a surprise after "yes".
  let maxSpendUsd;
  if (maxSpend !== undefined) {
    maxSpendUsd = Number(maxSpend);
    if (!Number.isFinite(maxSpendUsd) || maxSpendUsd <= 0) {
      console.error(`harness-eval: --max-spend must be a positive number of dollars (got "${maxSpend}").`);
      process.exit(2);
    }
  }
  let timeoutMs = DEFAULT_CELL_TIMEOUT_MS;
  if (timeoutFlag !== undefined) {
    const seconds = Number(timeoutFlag);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      console.error(`harness-eval: --timeout must be a positive number of seconds (got "${timeoutFlag}").`);
      process.exit(2);
    }
    timeoutMs = seconds * 1000;
  }

  let plan;
  try {
    plan = await readPlanFile(planPath);
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }

  // Instruction files are read before the estimate and the key, --dry-run included.
  let instructionsByArmId;
  try {
    instructionsByArmId = loadInstructionTexts(plan, planPath);
  } catch (err) {
    console.error(err.message);
    process.exit(2);
  }

  if (repeatsFlag !== undefined) {
    const repeatsValue = Number(repeatsFlag);
    if (!isPositiveInteger(repeatsValue)) {
      console.error(`harness-eval: --repeats must be a positive integer (got "${repeatsFlag}").`);
      process.exit(2);
    }
    plan.repeats = repeatsValue;
  }

  let cells;
  try {
    cells = await expandPlanFile(plan);
  } catch (err) {
    // The one throw here is the filename-collision check, before any run.
    console.error(`harness-eval: ${err.message}`);
    process.exit(2);
  }
  if (only) {
    cells = cells.filter((c) => c.id === only);
    if (!cells.length) {
      console.error(`harness-eval: --only "${only}" matched no cell in the expanded plan.`);
      process.exit(2);
    }
  }

  await printGrid(plan, cells);

  // The estimate prints for every invocation and needs no key.
  const {
    roster, estimateCells, parsePriceCatalog, formatUsd, judgeCostLines,
  } = await loadGraders();
  const judgeModelId = plan.judge ?? null;
  const { prices, judgePrice, error: fetchError } = await fetchPrices(roster, parsePriceCatalog, judgeModelId);
  const estimate = estimateCells(cells, prices);
  printEstimate(estimate, cells, {
    fetchError, formatUsd, judgeCostLines, judgeModelId, judgePrice,
  });
  const noise = comparisonNoiseWarning(plan, cells);
  if (noise) console.log(`\n${noise}`);

  if (dryRun) {
    // --dry-run must return before any key handling.
    if (process.env.OPENROUTER_API_KEY) {
      console.log('\n  ! OPENROUTER_API_KEY is set in this shell. A real run would REFUSE it — an inherited env var is');
      console.log('    readable at /proc/<pid>/environ by every descendant, including the Bash tool the model drives.');
      console.log('    Run it as:  env -u OPENROUTER_API_KEY node test-engine/harness-eval.mjs --plan <file> --key-file <path>');
    }
    console.log('\n(dry run: nothing was spawned and nothing was spent)');
    return;
  }

  // Read the key before the prompt, so a bad key file fails before anyone says yes.
  let apiKey;
  try {
    apiKey = loadApiKey({ keyFile });
  } catch (err) {
    console.error(`\n${err.message}`);
    process.exit(2);
  }
  // Hide the key file's path from `ps` as soon as it is read.
  scrubProcessTitle(`harness-eval (${path.basename(planPath)})`);

  if (!confirmed) {
    // Never quote a figure that cannot be stood behind.
    const pricedCount = estimate.perCell.filter((c) => c.usd !== null).length;
    const base = pricedCount === 0
      ? 'an UNKNOWN amount (no model in this plan could be priced — see above)'
      : estimate.unpriced.length
        ? `${formatUsd(estimate.totalUsd)} for ${pricedCount} of ${cells.length} cells, plus ${estimate.unpriced.length} unpriced model(s) — the real figure is HIGHER`
        : formatUsd(estimate.totalUsd);
    // The judge is not in the figure, and this line is the gate, so say so.
    const label = judgeModelId
      ? `${base}, PLUS up to ${cells.length} judge call${cells.length === 1 ? '' : 's'} to ${judgeModelId} that are NOT in that figure`
      : base;
    let ok;
    try {
      ok = await confirmSpend(label);
    } catch (err) {
      console.error(`\n${err.message}`);
      process.exit(2);
    }
    if (!ok) {
      console.log('Cancelled — nothing was spawned and nothing was spent.');
      return;
    }
  }

  const runs = resolveRunsDir();
  fs.mkdirSync(runs.dir, { recursive: true });
  console.log(`\nRunning ${cells.length} cell${cells.length === 1 ? '' : 's'} → ${runs.dir}`);
  if (maxSpendUsd !== undefined) console.log(`Spend cap: $${maxSpendUsd.toFixed(2)}, checked between cells.`);

  // Declared here so every exit path below can write the summary. The timestamp and build are
  // captured before the first cell.
  const startedISO = new Date().toISOString();
  const buildSha = resolveBuildSha(DESKTOP);
  /** In finishing order; filled by onResult. */
  const graded = [];

  // Named after the plan, so two experiments on one day do not overwrite each other.
  const { planFilenameSlug } = await loadGraders();
  const planSlug = planFilenameSlug(plan.name);

  const reportFile = path.join(runs.dir, `report-${planSlug}.md`);
  /** Every exit path with results writes a report. A render failure must not lose the exit code. */
  const writeReport = async ({ stopReason } = {}) => {
    if (!graded.length) return;
    try {
      const { renderReport } = await loadGraders();
      fs.writeFileSync(reportFile, renderReport(plan, graded, { startedISO, buildSha, stopReason }));
      console.log(`Report: ${reportFile}`);
    } catch (err) {
      console.error(`\nharness-eval: the results are on disk but the report could not be written: ${errText(err)}`);
      console.error(`  Per-cell transcripts and grades are in ${runs.dir}`);
    }
  };

  const summaryFile = path.join(runs.dir, `run-summary-${planSlug}.json`);
  const writeSummary = ({ stopReason, results, skipped }) => {
    fs.writeFileSync(summaryFile, JSON.stringify({
      plan: plan.name,
      stoppedEarly: Boolean(stopReason),
      stopReason: stopReason ?? null,
      // null, not 0: an unpriced matrix is not free.
      estimateUsd: estimate.perCell.some((c) => c.usd !== null) ? estimate.totalUsd : null,
      unpricedModels: estimate.unpriced,
      // `null` = which cells ran is unknown; `[]` would claim none did.
      completed: results ? results.map((r) => r.cellId) : null,
      failed: results ? results.filter((r) => r.error).map((r) => ({ cellId: r.cellId, error: r.error })) : null,
      neverRan: skipped ? skipped.map((c) => c.id) : null,
    }, null, 2));
  };

  const matrix = await runMatrix(cells, {
    maxSpendUsd,
    // Each cell gets its own arm's text; a baseline maps to undefined, not null.
    runOne: (cell) => runCell(cell, {
      apiKey,
      timeoutMs,
      instructionsText: instructionsByArmId.get(cell.instructionsId) ?? undefined,
    }),
    readUsage: () => fetchKeyUsage(apiKey),
    // Written as each cell finishes, so a stopped run keeps what was paid for.
    onResult: async (cell, result) => {
      // THE TRANSCRIPT IS WRITTEN FIRST, before checks, judge or report can fail.
      const file = await cellResultPath(runs.dir, cell);
      fs.writeFileSync(file, JSON.stringify(result, null, 2));
      const label = result.timedOut ? 'TIMED OUT' : (result.error ? 'error' : 'ok');
      console.log(`  ${label} → ${path.basename(file)}`);

      // gradeCell never throws; runMatrix treats a throw from here as a failing disk.
      const gradedCell = await gradeCell(cell, result, { apiKey, judgeModelId: plan.judge ?? null, runDir: runs.dir });
      graded.push(gradedCell);
      if (gradedCell.gradingError) console.log(`  not graded: ${gradedCell.gradingError}`);
    },
  }).catch(async (err) => {
    // Only a tagged error means nothing was spent. A rejection may not be an Error.
    const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
    if (err instanceof Error && err.beforeFirstCell) {
      console.error(
        `\nharness-eval: the run stopped BEFORE the first cell, so nothing was spawned and nothing was spent.`
        + `\n  ${err.message}`,
      );
      process.exit(2);
    }
    // Not attributable: claim nothing about what was spent.
    writeSummary({ stopReason: `the run failed in a way it could not attribute: ${detail}` });
    // Finished cells were billed and there is no resume, so they still get a report.
    await writeReport({ stopReason: `the run failed in a way it could not attribute: ${detail}` });
    console.error(
      `\nharness-eval: the run stopped and could not attribute the failure to a cell.`
      + `\n  ${detail}`
      + `\n  Cells may already have run and been BILLED. Per-cell results, if any, are in ${runs.dir}`
      + `\n  Summary: ${summaryFile}`,
    );
    // 3 (stopped early), not 2: completeness is unknown.
    process.exit(3);
  });
  const { results, skipped, stopReason } = matrix;

  // `skipped` names exactly which rows never ran.
  writeSummary({ stopReason, results, skipped });
  await writeReport({ stopReason });

  console.log(`\n${results.length} of ${cells.length} cells ran. Summary: ${summaryFile}`);
  if (stopReason) {
    console.error(`\nSTOPPED EARLY: ${stopReason}`);
    console.error(`\nThese ${skipped.length} cell${skipped.length === 1 ? '' : 's'} never ran:`);
    for (const cell of skipped) console.error(`  ${cell.id}`);
    // 3 so a script cannot read an incomplete matrix as finished.
    process.exit(3);
  }
}

// Run main only as the entry point, so tests can import this file.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Without this a rejection would exit 0.
  main(process.argv.slice(2)).catch((err) => {
    console.error(err instanceof Error ? (err.stack ?? err.message) : String(err));
    process.exit(1);
  });
}

export {
  readPlanFile, loadInstructionTexts, expandPlanFile, cellResultPath, resolveRunsDir, runCell, workerEnv, redactKey, loadGraders,
  loadApiKey, scrubProcessTitle, runMatrix, fetchKeyUsage, comparisonNoiseWarning, DEFAULT_CELL_TIMEOUT_MS,
};
