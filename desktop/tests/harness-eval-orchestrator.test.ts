import { describe, it, expect, beforeAll, afterAll, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createRequire } from 'module';
import { pathToFileURL } from 'url';
import { execFileSync } from 'child_process';
import { graderRoot as srcGraderRoot, harnessRoot as srcHarnessRoot } from '../src/main/harness/eval/paths';
// Task 8c: the instructions axis is only real if the text reaches the SESSION,
// so this suite drives the same runCase + capturing model factory the runner
// suite uses to read back the system prompt a model was actually handed.
import { runCase } from '../src/main/harness/eval/run-case';
import { capturingFactory } from './helpers/harness-fakes';

const DESKTOP = path.resolve(__dirname, '..');
const COMPILED_PATHS = path.join(DESKTOP, 'dist/main/harness/eval/paths.js');
const CLI = path.join(DESKTOP, 'test-engine/harness-eval.mjs');
const requireCjs = createRequire(import.meta.url);

// Every temp folder goes through tmpDir for one teardown (suite runs otherwise pile them up in the OS temp
// dir); retries because a CLI child may still be writing.
const TEMP_DIRS: string[] = [];
function tmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}
afterAll(() => {
  for (const dir of TEMP_DIRS) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
});

// Most tests here SPAWN real node processes, so a per-test wall-clock budget measures machine load. 120s is a
// hang detector; no per-test budget below, since one would override it.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

/** Every grader module the orchestrator loads from its OWN dist. */
const REQUIRED_DIST_MODULES = [
  COMPILED_PATHS,
  path.join(DESKTOP, 'dist/main/harness/eval/matrix.js'),
  path.join(DESKTOP, 'dist/main/harness/eval/cases/index.js'),
  path.join(DESKTOP, 'dist/main/harness/eval/battery.js'),
];

/**
 * Build dist/ when it is not built. CI runs tests before any build and Windows never builds, so skipping would
 * leave grader isolation checked nowhere. Builds only what the CLI and worker import, from the project's
 * tsconfig with `--noCheck` (type errors are verify.sh's job; output matches `build:main`), into a temp folder
 * then renamed into dist/ so no one loads a half-written file.
 */
function ensureBuiltGraders(): void {
  const missing = REQUIRED_DIST_MODULES.filter((file) => !fs.existsSync(file));
  if (missing.length === 0) return;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-eval-dist-'));
  try {
    const tsconfig = path.join(tmp, 'tsconfig.json');
    fs.writeFileSync(tsconfig, JSON.stringify({
      extends: path.join(DESKTOP, 'tsconfig.json'),
      files: graderEntrySources(),
      include: [],
    }));
    execFileSync(process.execPath, [
      requireCjs.resolve('typescript/bin/tsc'), '-p', tsconfig, '--noCheck', '--outDir', path.join(tmp, 'out'),
    ], { cwd: DESKTOP, stdio: 'pipe' });
    publishInto(path.join(tmp, 'out'), path.join(DESKTOP, 'dist'));
  } catch (err) {
    // stdio 'pipe' puts tsc's diagnostics on err.stdout, so re-throw WITH them.
    const e = err as { message?: string; stdout?: Buffer | string; stderr?: Buffer | string };
    throw new Error([
      `Could not build dist/ for the harness-eval tests (they need ${missing.join(', ')}).`,
      e.message,
      String(e.stdout ?? '').trim(),
      String(e.stderr ?? '').trim(),
    ].filter(Boolean).join('\n'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  }
  const stillMissing = REQUIRED_DIST_MODULES.filter((file) => !fs.existsSync(file));
  if (stillMissing.length) {
    throw new Error(`tsc reported success but these are still missing: ${stillMissing.join(', ')}`);
  }
}

/** The source of every dist module the CLI and its worker import, read off
 *  their own `main/harness/….js` strings — so a grader added to the CLI is
 *  built here without anyone remembering to list it. */
function graderEntrySources(): string[] {
  const rels = new Set<string>();
  for (const file of ['test-engine/harness-eval.mjs', 'test-engine/harness-eval-worker.mjs']) {
    const text = fs.readFileSync(path.join(DESKTOP, file), 'utf8');
    for (const m of text.matchAll(/main\/harness\/[\w/.-]+?\.js/g)) rels.add(m[0]);
  }
  const sources = [...rels].map((rel) => path.join(DESKTOP, 'src', rel.replace(/\.js$/, '.ts')));
  const absent = sources.filter((s) => !fs.existsSync(s));
  if (absent.length) throw new Error(`harness-eval names dist modules with no source: ${absent.join(', ')}`);
  return sources;
}

/** Move a compiled tree into dist/, each changed file by one rename (never an
 *  in-place write), identical files untouched. */
function publishInto(from: string, to: string): void {
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dest = path.join(to, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(dest, { recursive: true });
      publishInto(src, dest);
      continue;
    }
    const bytes = fs.readFileSync(src);
    if (fs.existsSync(dest) && fs.readFileSync(dest).equals(bytes)) continue;
    const staged = `${dest}.${process.pid}.tmp`;
    fs.writeFileSync(staged, bytes);
    try {
      fs.renameSync(staged, dest);
    } catch (err) {
      // Windows refuses to rename over a file another process holds open; a copy
      // there is what the old in-place build did anyway.
      fs.rmSync(staged, { force: true });
      if ((err as NodeJS.ErrnoException).code !== 'EPERM' && (err as NodeJS.ErrnoException).code !== 'EACCES') throw err;
      fs.copyFileSync(src, dest);
    }
  }
}

// The build is a tsc run, so give the hook room; the default 10s
// hook timeout would fail on a cold tree for no reason but the clock.
const BUILD_TIMEOUT_MS = 300_000;

/** Run a one-off ES-module script under plain node (no vitest transform). */
function runNode(source: string): { status: number | null; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', source], {
      cwd: DESKTOP,
      encoding: 'utf8',
      stdio: 'pipe',
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    const e = err as { status: number | null; stdout: string; stderr: string };
    return { status: e.status, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
}

const q = (p: string) => JSON.stringify(p);

/**
 * Asserts MODULE IDENTITY for every grader: `loadGraders()` must hand back the very object `require()` gets
 * from `<desktop>/dist`. Content proves nothing, since a cell's `dist` is another checkout of this same repo.
 */
const GRADER_IDENTITY_PROBE = `
import { createRequire } from 'module';
import * as path from 'path';
const require_ = createRequire(${q(path.join(DESKTOP, 'package.json'))});
const matrixJs  = ${q(path.join(DESKTOP, 'dist/main/harness/eval/matrix.js'))};
const casesJs   = ${q(path.join(DESKTOP, 'dist/main/harness/eval/cases/index.js'))};
const batteryJs = ${q(path.join(DESKTOP, 'dist/main/harness/eval/battery.js'))};
const pathsJs   = ${q(COMPILED_PATHS)};

// WHY the file URL: Node's ESM loader rejects a bare absolute path on Windows
// (a D: drive path parses as protocol 'd:' → ERR_UNSUPPORTED_ESM_URL_SCHEME). It is
// still the same file through the same loader, so the require()-vs-import()
// module-cache identity this probe measures is unaffected.
const { loadGraders } = await import(${q(pathToFileURL(CLI).href)});
const g = await loadGraders();

const problems = [];
const same = (name, actual, expected) => { if (actual !== expected) problems.push(name); };
same('matrix.validatePlan', g.validatePlan, require_(matrixJs).validatePlan);
same('matrix.expandPlan',   g.expandPlan,   require_(matrixJs).expandPlan);
same('matrix.cellFilename', g.cellFilename, require_(matrixJs).cellFilename);
same('cases.allCaseIds',    g.allCaseIds,   require_(casesJs).allCaseIds);
same('cases.getCase',       g.getCase,      require_(casesJs).getCase);
same('paths.graderRoot',    g.graderRoot,   require_(pathsJs).graderRoot);
same('paths.harnessRoot',   g.harnessRoot,  require_(pathsJs).harnessRoot);

// battery.js is the one grader whose export is CALLED rather than handed back
// ("roster: battery.loadRoster(ROSTER_FILE)"), so there is no function
// reference to compare. Its equivalent evidence is the module cache: after
// loadGraders() exactly ONE battery.js may be loaded, and it must be this
// checkout's. A second root shows up here as a second cache entry.
const batteries = Object.keys(require_.cache)
  .filter((k) => k.endsWith(path.join('harness', 'eval', 'battery.js')));
if (batteries.length !== 1 || batteries[0] !== batteryJs) {
  problems.push('battery.js loaded from [' + batteries.join(', ') + '] instead of ' + batteryJs);
}

if (problems.length) {
  console.error('GRADER IDENTITY MISMATCH — these did not come from ' + ${q(path.join(DESKTOP, 'dist'))} + ':');
  for (const p of problems) console.error('  - ' + p);
  process.exit(1);
}
console.log('grader identity OK');
`;

describe('grader isolation', () => {
  // WHY the COMPILED module: paths.ts answers from `__dirname`, so only the dist copy gives production's value.
  let compiled: { graderRoot: (c: { dist: string }) => string; harnessRoot: (c: { dist: string }) => string };

  beforeAll(() => {
    ensureBuiltGraders();
    // createRequire, not import(): dist/ is CommonJS (package.json is
    // "type": "commonjs") and this loads it exactly the way Node does for the
    // .mjs entry points, with no vite transform in between.
    compiled = requireCjs(COMPILED_PATHS);
  }, BUILD_TIMEOUT_MS);

  it('resolves graders against its own checkout, never the dist under test', () => {
    // Exact value, not a not-toContain: `return "/"` would have passed the
    // original assertion while breaking every grader load.
    expect(compiled.graderRoot({ dist: '/somewhere/else/dist' })).toBe(path.join(DESKTOP, 'dist'));
  });

  it('resolves the harness under test against the given dist', () => {
    expect(compiled.harnessRoot({ dist: '/somewhere/else/dist' })).toBe('/somewhere/else/dist');
  });

  it('ignores its argument entirely (two different dists, one answer)', () => {
    expect(compiled.graderRoot({ dist: '/a/dist' })).toBe(compiled.graderRoot({ dist: '/b/dist' }));
    // The source module keeps the same invariant, failing before any rebuild (its value differs: src/ vs
    // dist/).
    expect(srcGraderRoot({ dist: '/a/dist' })).toBe(srcGraderRoot({ dist: '/b/dist' }));
    expect(srcHarnessRoot({ dist: '/a/dist' })).toBe('/a/dist');
  });

  it('loads the case registry and the matrix from its own dist, not a cell dist', async () => {
    // Every grader must come from graderRoot(), or a branch-vs-master run compares two graders too. Node shares
    // its module cache between require() and import() of CommonJS, so identity is the instrument. Spawned in
    // plain node to measure the CLI as it ships.
    const { status, stdout, stderr } = runNode(GRADER_IDENTITY_PROBE);
    expect(`${stdout}${stderr}`.trim()).toContain('grader identity OK');
    expect(status).toBe(0);

    // ...and, in-process, that the graders genuinely answer. (These two do NOT
    // discriminate the root — see above — they only prove the modules loaded.)
    const { loadGraders } = await import('../test-engine/harness-eval.mjs');
    const graders = await loadGraders();
    expect(graders.allCaseIds()).toContain('harness-battery');
    expect(graders.roster.map((r: { label: string }) => r.label)).toContain('Claude Opus 5');
  }, BUILD_TIMEOUT_MS);
});

// ---------------------------------------------------------------------------

function writePlan(plan: unknown): string {
  const dir = tmpDir('harness-eval-plan-');
  const file = path.join(dir, 'plan.json');
  fs.writeFileSync(file, JSON.stringify(plan));
  return file;
}

/** writePlan plus sibling files NEXT TO the plan: instruction paths resolve against the plan's directory, not
 *  the cwd. */
function writePlanWithFiles(plan: unknown, files: Record<string, string>): string {
  const dir = tmpDir('harness-eval-plan-');
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  const file = path.join(dir, 'plan.json');
  fs.writeFileSync(file, JSON.stringify(plan));
  return file;
}

// REAL ids: `validatePlan` cross-checks cases against the registry and models against roster labels.
const BASE_PLAN = {
  name: 'unit-test-plan',
  cases: ['harness-battery'],
  instructions: [{ id: 'baseline', file: null }],
  models: ['Claude Opus 5'],
};

// Report and summary files are named after the plan (planFilenameSlug); every CLI test uses BASE_PLAN's name.
const REPORT_FILENAME = 'report-unit-test-plan.md';
const SUMMARY_FILENAME = 'run-summary-unit-test-plan.json';

describe('plan validation goes through matrix.ts validatePlan', () => {
  beforeAll(ensureBuiltGraders, BUILD_TIMEOUT_MS);

  it('rejects a case id that is not in the registry — which the deleted local validator never did', async () => {
    const { readPlanFile } = await import('../test-engine/harness-eval.mjs');
    // A plan naming an unknown case must be refused with the valid set printed, not billed. Matched anywhere in
    // the list, so a new case sorting earlier does not break it.
    await expect(readPlanFile(writePlan({ ...BASE_PLAN, cases: ['confgi-investigation'] })))
      .rejects.toThrow(/Unknown case id "confgi-investigation"\. Known case ids: .*harness-battery/);
  });

  it('rejects a model that is not a roster label', async () => {
    const { readPlanFile } = await import('../test-engine/harness-eval.mjs');
    await expect(readPlanFile(writePlan({ ...BASE_PLAN, models: ['anthropic/claude-opus-5'] })))
      .rejects.toThrow(/Unknown model "anthropic\/claude-opus-5"\. Known models: .*Claude Opus 5/);
  });

  it('names the plan file, which validatePlan itself cannot know', async () => {
    const { readPlanFile } = await import('../test-engine/harness-eval.mjs');
    const file = writePlan({ ...BASE_PLAN, cases: ['nope'] });
    await expect(readPlanFile(file)).rejects.toThrow(new RegExp(`plan "${file.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')}" is invalid`));
  });

  it('rejects a build arm with no dist, naming the arm', async () => {
    const { readPlanFile } = await import('../test-engine/harness-eval.mjs');
    const file = writePlan({
      ...BASE_PLAN,
      builds: [{ id: 'current', dist: '/a/dist' }, { id: 'master' }],
    });
    // Otherwise the "master" arm silently runs this checkout's build.
    await expect(readPlanFile(file)).rejects.toThrow(/Build arm "master" has an invalid "dist"/);
  });

  it('accepts build arms that all name a dist', async () => {
    const { readPlanFile, expandPlanFile } = await import('../test-engine/harness-eval.mjs');
    // path.resolve, not a literal: '/a/dist' is only drive-relative on Windows.
    const A = path.resolve('/a/dist');
    const B = path.resolve('/b/dist');
    const file = writePlan({
      ...BASE_PLAN,
      builds: [{ id: 'current', dist: A }, { id: 'master', dist: B }],
    });
    const cells = await expandPlanFile(await readPlanFile(file));
    expect(cells.map((c: { dist: string }) => c.dist)).toEqual([A, B]);
  });

  it('resolves a relative build dist against the plan file, not the cwd', async () => {
    // A relative dist would resolve against the worker's cwd, so the orchestrator resolves it once, against the
    // plan.
    const { readPlanFile, expandPlanFile } = await import('../test-engine/harness-eval.mjs');
    const file = writePlan({ ...BASE_PLAN, builds: [{ id: 'master', dist: 'sibling/dist' }] });
    const cells = await expandPlanFile(await readPlanFile(file));
    expect(cells[0].dist).toBe(path.join(path.dirname(file), 'sibling/dist'));
  });

  it('defaults to an ABSOLUTE current build when the plan names none', async () => {
    const { readPlanFile, expandPlanFile } = await import('../test-engine/harness-eval.mjs');
    const cells = await expandPlanFile(await readPlanFile(writePlan(BASE_PLAN)));
    expect(cells[0].buildId).toBe('current');
    expect(cells[0].dist).toBe(path.join(DESKTOP, 'dist'));
  });

  it('rejects a non-positive-integer repeats in the plan file', async () => {
    const { readPlanFile } = await import('../test-engine/harness-eval.mjs');
    await expect(readPlanFile(writePlan({ ...BASE_PLAN, repeats: 0 })))
      .rejects.toThrow(/"repeats" must be a positive integer/);
  });

  it('rejects an instruction arm that omits "file", naming the arm', async () => {
    const { readPlanFile } = await import('../test-engine/harness-eval.mjs');
    // An arm that forgot `file` would be identical to a baseline and billed as a comparison.
    const file = writePlan({
      ...BASE_PLAN,
      instructions: [{ id: 'baseline', file: null }, { id: 'terse' }],
    });
    await expect(readPlanFile(file)).rejects.toThrow(/Instruction arm "terse" has no "file" key/);
    // The REASON is what a non-developer needs.
    await expect(readPlanFile(file)).rejects.toThrow(/cannot be told apart from a deliberate null baseline/);
  });

  it('rejects a plan where EVERY arm forgot "file", not just one of them', async () => {
    const { readPlanFile } = await import('../test-engine/harness-eval.mjs');
    // No arm has the key: the whole instructions axis would be one task repeated.
    const file = writePlan({
      ...BASE_PLAN,
      instructions: [{ id: 'baseline' }, { id: 'terse' }],
    });
    await expect(readPlanFile(file)).rejects.toThrow(/Instruction arm "baseline" has no "file" key/);
  });

  it('rejects an instruction arm whose "file" is neither a path nor null', async () => {
    const { readPlanFile } = await import('../test-engine/harness-eval.mjs');
    // '' would be carried as a falsy instructionsFile, collapsing into the baseline.
    const file = writePlan({
      ...BASE_PLAN,
      instructions: [{ id: 'baseline', file: null }, { id: 'terse', file: '' }],
    });
    await expect(readPlanFile(file)).rejects.toThrow(/Instruction arm "terse" has an invalid "file": ""/);
  });

  it('rejects two baseline arms, which are not a comparison', async () => {
    const { readPlanFile } = await import('../test-engine/harness-eval.mjs');
    // Also carried over from the deleted local validator — matrix.ts had no
    // equivalent rule, so two `"file": null` arms validated cleanly and would
    // have run one task twice, billed as an instructions comparison.
    const file = writePlan({
      ...BASE_PLAN,
      instructions: [{ id: 'baseline', file: null }, { id: 'control', file: null }],
    });
    await expect(readPlanFile(file)).rejects.toThrow(/all set "file": null/);
  });

  it('rejects a non-string entry in cases or models', async () => {
    const { readPlanFile } = await import('../test-engine/harness-eval.mjs');
    // `cases: [null]` must be caught by membership, not only non-emptiness.
    await expect(readPlanFile(writePlan({ ...BASE_PLAN, cases: [null] })))
      .rejects.toThrow(/Unknown case id null/);
    await expect(readPlanFile(writePlan({ ...BASE_PLAN, models: ['Claude Opus 5', 7] })))
      .rejects.toThrow(/Unknown model 7/);
  });
});

describe('CLI flag parsing', () => {
  beforeAll(ensureBuiltGraders, BUILD_TIMEOUT_MS);

  // Spawned rather than imported: the flag is parsed in main(), and the point
  // of the fix is the process's exit code, which only a real process has.
  function run(args: string[]): { status: number | null; stderr: string } {
    try {
      execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', stdio: 'pipe' });
      return { status: 0, stderr: '' };
    } catch (err) {
      const e = err as { status: number | null; stderr: string };
      return { status: e.status, stderr: e.stderr };
    }
  }

  it('rejects a non-numeric value instead of printing "Repeats: NaN" and exiting 0', () => {
    const file = writePlan(BASE_PLAN);
    const { status, stderr } = run(['--plan', file, '--repeats', 'abc']);
    expect(status).toBe(2);
    expect(stderr).toContain('--repeats must be a positive integer (got "abc")');
  });

  it('rejects zero', () => {
    const file = writePlan(BASE_PLAN);
    expect(run(['--plan', file, '--repeats', '0']).status).toBe(2);
  });

  it('rejects a flag given no value instead of eating the next flag', () => {
    // `--plan --dry-run` must not take "--dry-run" as the plan path.
    const { status, stderr } = run(['--plan', '--dry-run']);
    expect(status).toBe(2);
    expect(stderr).toContain('--plan needs a value, but the next argument is the flag "--dry-run"');
    expect(stderr).not.toContain('could not read plan');
  });

  it('rejects a trailing flag with nothing after it', () => {
    const { status, stderr } = run(['--plan']);
    expect(status).toBe(2);
    expect(stderr).toContain('--plan needs a value, but nothing followed it');
  });

  it('does not advertise models a --only run will not touch', () => {
    // The grid's axis lines must reflect the FILTERED cells. MODELS is the axis: the registry has one case.
    const file = writePlan({ ...BASE_PLAN, models: ['Claude Opus 5', 'Grok 4.5'] });
    const out = execFileSync(
      process.execPath,
      [CLI, '--plan', file, '--only', 'harness-battery|baseline|Claude Opus 5|current|0', '--dry-run'],
      { encoding: 'utf8' },
    );
    expect(out).toContain('Models: Claude Opus 5\n');
    expect(out).toContain('1 cell:');
    expect(out).not.toContain('Grok 4.5');
    // ...and an UNFILTERED run of the same plan still lists both.
    const all = execFileSync(process.execPath, [CLI, '--plan', file, '--dry-run'], { encoding: 'utf8' });
    expect(all).toContain('Models: Claude Opus 5, Grok 4.5\n');
  });

  it('accepts a positive integer and expands that many repeats', () => {
    const file = writePlan(BASE_PLAN);
    const out = execFileSync(process.execPath, [CLI, '--plan', file, '--repeats', '3', '--dry-run'], {
      encoding: 'utf8',
      // No key in the environment at all — --dry-run must not need one.
      env: { ...process.env, OPENROUTER_API_KEY: undefined } as NodeJS.ProcessEnv,
    });
    expect(out).toContain('3 cells');
    // Repeats is a COUNT of distinct indices, not max(repeat): matrix.js
    // numbers repeats from 0, so a max would have printed "Repeats: 2" here.
    expect(out).toContain('Repeats: 3\n');
  });
});

describe('every path derived from a cell goes through cellFilename', () => {
  beforeAll(ensureBuiltGraders, BUILD_TIMEOUT_MS);

  // The characters that make a raw cell id unusable as a filename. '|' is
  // Windows-reserved and the model axis carries roster LABELS ("Claude Opus
  // 5"), so a real cell id contains both a reserved character and spaces.
  const UNSAFE = /[|\s]/;

  it('produces a result path with no "|" and no space, from a real plan', async () => {
    const { readPlanFile, expandPlanFile, cellResultPath } = await import('../test-engine/harness-eval.mjs');
    const cells = await expandPlanFile(await readPlanFile(writePlan(BASE_PLAN)));
    // Proof the input really did contain both hazards — otherwise this test
    // could pass by them never having been there at all.
    expect(cells[0].id).toMatch(/\|/);
    expect(cells[0].id).toMatch(/\s/);
    const resolved = await cellResultPath('/runs', cells[0]);
    expect(path.basename(resolved)).not.toMatch(UNSAFE);
    // ...and it is not merely a sanitised id: the digest suffix is what keeps
    // two cells whose readable slugs collapse to the same slug distinct.
    expect(path.basename(resolved)).toMatch(/^harness-battery_baseline_claude-opus-5_current_0_[0-9a-f]{16}\.json$/);
  });

  it('is the path the CLI actually prints, not just an unused helper', () => {
    // Asserts the filename in the CLI's own output: a helper nothing calls proves nothing.
    const file = writePlan({ ...BASE_PLAN, models: ['Claude Opus 5'] });
    const out = execFileSync(process.execPath, [CLI, '--plan', file, '--dry-run'], { encoding: 'utf8' });
    const line = out.split('\n').find((l) => l.trim().startsWith('e.g. '));
    expect(line).toBeDefined();
    const printed = line!.trim().replace(/^e\.g\. /, '').replace(/ \(one file per cell\)$/, '');
    expect(printed).not.toMatch(UNSAFE);
    expect(printed).toMatch(/^harness-battery_baseline_claude-opus-5_current_0_[0-9a-f]{16}\.json$/);
  });
});

describe('runCell refuses to run a cell it cannot run honestly', () => {
  // runCell() imports graders from dist/ before spawning, so this suite has the same build dependency.
  beforeAll(ensureBuiltGraders, BUILD_TIMEOUT_MS);

  // A real case id and a real roster label (Task 8 Step 0): runCell now looks
  // both up, so an invented pair would fail on the lookup rather than on the
  // guard each test is about.
  const cell = {
    id: 'harness-battery|baseline|Claude Opus 5|current|0',
    caseId: 'harness-battery',
    instructionsId: 'baseline',
    instructionsFile: null as string | null,
    model: 'Claude Opus 5',
    buildId: 'current',
    dist: '/a/dist',
    repeat: 0,
  };

  it('throws when the cell names a case that is not in the registry', async () => {
    const { runCell } = await import('../test-engine/harness-eval.mjs');
    // The case body comes from the registry, so an unknown caseId must be refused by name, not run some default
    // task.
    await expect(runCell({ ...cell, caseId: 'nope' }, { apiKey: 'sk-fake' }))
      .rejects.toThrow(/Unknown case "nope"\. Known cases: .*harness-battery/);
  });

  it('throws when the cell has no dist, naming the build arm', async () => {
    const { runCell } = await import('../test-engine/harness-eval.mjs');
    await expect(runCell({ ...cell, dist: '' }, { apiKey: 'sk-fake' }))
      .rejects.toThrow(/build arm "current"\) has no "dist"/);
  });

  it.each(['.', 'dist', './dist', '../other/dist'])('refuses a RELATIVE dist (%s) before spawning anything', async (dist) => {
    const { runCell } = await import('../test-engine/harness-eval.mjs');
    // A relative dist is truthy, so a falsy check would let it through to a paid spawn resolved against the
    // cwd. `rejects` proves nothing spawned: every path that reaches the child RESOLVES with a result.
    await expect(runCell({ ...cell, dist }, { apiKey: 'sk-fake' }))
      .rejects.toThrow(/has a RELATIVE "dist"/);
  });

  it('throws when the cell names a model that is not a roster label', async () => {
    const { runCell } = await import('../test-engine/harness-eval.mjs');
    // Plan `models` are roster LABELS; OpenRouter needs the model ID.
    await expect(runCell({ ...cell, model: 'Claude Opus 9' }, { apiKey: 'sk-fake' }))
      .rejects.toThrow(/names model "Claude Opus 9", which is not a label in .*review-roster\.json/);
  });

  it('throws when an instruction arm names a file nobody resolved, naming the arm', async () => {
    const { runCell } = await import('../test-engine/harness-eval.mjs');
    // The instructions axis is guarded like the case axis, or arms are identical and billed as a matrix.
    await expect(runCell(
      { ...cell, instructionsId: 'terse', instructionsFile: 'instructions/terse.md' },
      { apiKey: 'sk-fake' },
    )).rejects.toThrow(/instruction arm "terse" declares a file \("instructions\/terse\.md"\)/);
  });

  it('does not throw for the baseline arm, and delivers the config over stdin', async () => {
    const { runCell } = await import('../test-engine/harness-eval.mjs');
    // 1. `file: null` must NOT be blocked: the guard is about an unread file. It fails on the worker side.
    // 2. The ONLY pin on the stdin config channel: exit 1 alone also covers "stdin closed without a config",
    //    while "could not load the harness under test from /a/dist" needs a DELIVERED config.
    const result = await runCell({ ...cell, instructionsFile: null }, { apiKey: 'sk-fake' });
    expect(result.error).toContain('could not load the harness under test from "/a/dist"');
    // The non-delivery messages, named explicitly so this test fails loudly
    // rather than confusingly if the config ever stops arriving.
    expect(result.error).not.toContain('stdin closed without a config');
    expect(result.error).not.toContain('is not valid JSON');
    // ...and the config it delivered carried the case body from the registry
    // rather than nothing: a config with no prompt is refused by the worker
    // BEFORE it ever tries the dist import, with a different message.
    expect(result.error).not.toContain('has no "prompt"');
  });
});

describe('expandPlan carries the instruction arm file onto every cell', () => {
  beforeAll(ensureBuiltGraders, BUILD_TIMEOUT_MS);

  it('copies arm.file so runCell can tell "nothing to load" from "not loaded yet"', async () => {
    const { readPlanFile, expandPlanFile } = await import('../test-engine/harness-eval.mjs');
    const file = writePlan({
      ...BASE_PLAN,
      instructions: [{ id: 'baseline', file: null }, { id: 'terse', file: 'instructions/terse.md' }],
    });
    const cells = await expandPlanFile(await readPlanFile(file));
    expect(cells.map((c: { instructionsFile: string | null }) => c.instructionsFile))
      .toEqual([null, 'instructions/terse.md']);
  });
});

describe('loadInstructionTexts — the instructions axis actually reads its files', () => {
  beforeAll(ensureBuiltGraders, BUILD_TIMEOUT_MS);

  const twoArms = (file: string) => ({
    ...BASE_PLAN,
    instructions: [{ id: 'baseline', file: null }, { id: 'draft', file }],
  });

  it('reads each arm\'s file relative to the PLAN FILE, not the cwd', async () => {
    const { readPlanFile, loadInstructionTexts } = await import('../test-engine/harness-eval.mjs');
    // The file exists ONLY beside the plan, so cwd-relative resolution would fail.
    const planFile = writePlanWithFiles(
      twoArms('instructions/draft.md'),
      { 'instructions/draft.md': '# Draft rules\n\nAlways say banana.\n' },
    );
    const texts = loadInstructionTexts(await readPlanFile(planFile), planFile);
    expect(texts.get('draft')).toBe('# Draft rules\n\nAlways say banana.\n');
    // The baseline arm has nothing to read and must stay distinguishable from
    // "an arm whose file has not been read yet".
    expect(texts.get('baseline')).toBeNull();
  });

  it('fails before any spend when a declared file cannot be read, naming the path and the real errno', async () => {
    const { readPlanFile, loadInstructionTexts } = await import('../test-engine/harness-eval.mjs');
    const planFile = writePlanWithFiles(twoArms('instructions/missing.md'), {});
    const abs = path.join(path.dirname(planFile), 'instructions/missing.md');
    const plan = await readPlanFile(planFile);
    let err: Error | undefined;
    try {
      loadInstructionTexts(plan, planFile);
    } catch (e) { err = e as Error; }
    expect(err).toBeDefined();
    expect(err!.message).toContain('instruction arm "draft"');
    // The RESOLVED path, because "instructions/missing.md" alone does not tell
    // the reader which directory it was looked for in.
    expect(err!.message).toContain(abs);
    // The REAL I/O error, verbatim. Never a guessed cause.
    expect(err!.message).toContain('ENOENT');
  });

  it('passes through a DIFFERENT io error verbatim, so the message is not a hardcoded "file not found"', async () => {
    const { readPlanFile, loadInstructionTexts } = await import('../test-engine/harness-eval.mjs');
    // A directory where a file was expected: EISDIR, a different mistake with a
    // different fix. A loader that hardcoded "no such file" would be wrong here
    // and this assertion is what stops that from being written.
    const planFile = writePlanWithFiles(twoArms('instructions'), { 'instructions/keep.md': 'x' });
    const plan = await readPlanFile(planFile);
    expect(() => loadInstructionTexts(plan, planFile)).toThrow(/EISDIR|illegal operation on a directory/);
    expect(() => loadInstructionTexts(plan, planFile)).not.toThrow(/ENOENT/);
  });

  it('rejects two arms whose files hold the SAME text — that is one arm run twice', async () => {
    const { readPlanFile, loadInstructionTexts } = await import('../test-engine/harness-eval.mjs');
    // validatePlan sees only paths; a copied, unedited file would bill a matrix of identical arms.
    const body = '# Rules\n\nBe terse.\n';
    const planFile = writePlanWithFiles({
      ...BASE_PLAN,
      instructions: [{ id: 'draft', file: 'draft.md' }, { id: 'tightened', file: 'tightened.md' }],
    }, { 'draft.md': body, 'tightened.md': body });
    const plan = await readPlanFile(planFile);
    expect(() => loadInstructionTexts(plan, planFile))
      .toThrow(/arms "draft" and "tightened" resolve to the SAME instructions text/);
  });

  it('counts two files that differ only in trailing whitespace as the same text', async () => {
    const { readPlanFile, loadInstructionTexts } = await import('../test-engine/harness-eval.mjs');
    // A trailing newline changes no instruction the model reads, so treating it
    // as a difference would let the identical-arms check be defeated by one
    // keystroke.
    const planFile = writePlanWithFiles({
      ...BASE_PLAN,
      instructions: [{ id: 'draft', file: 'draft.md' }, { id: 'tightened', file: 'tightened.md' }],
    }, { 'draft.md': '# Rules\n\nBe terse.', 'tightened.md': '# Rules\n\nBe terse.\n\n  ' });
    const plan = await readPlanFile(planFile);
    expect(() => loadInstructionTexts(plan, planFile)).toThrow(/resolve to the SAME instructions text/);
  });

  it('rejects an arm whose file is empty or whitespace-only — the same condition as the null baseline', async () => {
    const { readPlanFile, loadInstructionTexts } = await import('../test-engine/harness-eval.mjs');
    // An empty instructions file is the baseline under another name; only the loader can see that.
    const planFile = writePlanWithFiles(twoArms('draft.md'), { 'draft.md': '\n \t\n' });
    const plan = await readPlanFile(planFile);
    expect(() => loadInstructionTexts(plan, planFile))
      .toThrow(/instruction arm "draft" declares "draft\.md".*that file is empty/s);
    expect(() => loadInstructionTexts(plan, planFile)).toThrow(/same condition as "file": null/);
  });

  it('accepts two arms whose files genuinely differ', async () => {
    const { readPlanFile, loadInstructionTexts } = await import('../test-engine/harness-eval.mjs');
    const planFile = writePlanWithFiles({
      ...BASE_PLAN,
      instructions: [
        { id: 'baseline', file: null },
        { id: 'draft', file: 'draft.md' },
        { id: 'tightened', file: 'tightened.md' },
      ],
    }, { 'draft.md': '# Draft\n\nSay banana.\n', 'tightened.md': '# Tightened\n\nSay kumquat.\n' });
    const texts = loadInstructionTexts(await readPlanFile(planFile), planFile);
    expect([...texts.keys()]).toEqual(['baseline', 'draft', 'tightened']);
    expect(texts.get('draft')).toContain('banana');
    expect(texts.get('tightened')).toContain('kumquat');
  });
});

describe('two instruction arms produce two different CLAUDE.md bodies reaching the session', () => {
  beforeAll(ensureBuiltGraders, BUILD_TIMEOUT_MS);

  // Follows the whole chain: plan file → loadInstructionTexts → runCase `instructions` → CLAUDE.md in the
  // fixture → the system prompt the model is handed (capturingFactory). runCell's subprocess hop is covered
  // through the real CLI below.
  it('carries each arm\'s own file into its own project-instructions block', async () => {
    const { readPlanFile, loadInstructionTexts } = await import('../test-engine/harness-eval.mjs');
    const planFile = writePlanWithFiles({
      ...BASE_PLAN,
      instructions: [{ id: 'draft', file: 'draft.md' }, { id: 'tightened', file: 'tightened.md' }],
    }, {
      'draft.md': '# Draft guidance\n\nALWAYS_SAY_BANANA before answering.\n',
      'tightened.md': '# Tightened guidance\n\nALWAYS_SAY_KUMQUAT before answering.\n',
    });
    const texts = loadInstructionTexts(await readPlanFile(planFile), planFile);

    const captured: string[] = [];
    for (const armId of ['draft', 'tightened']) {
      await runCase({
        modelFactory: capturingFactory(captured),
        modelId: 'test/model', label: 'test', prompt: 'hi', contextLength: 64_000,
        instructions: texts.get(armId),
      });
    }

    const [draftPrompt, tightenedPrompt] = captured;
    // Both went through the REAL project-instructions path, not a pretend one.
    expect(draftPrompt).toContain('<project-instructions source="CLAUDE.md">');
    expect(tightenedPrompt).toContain('<project-instructions source="CLAUDE.md">');
    // ...and each carries ITS OWN arm's text and not the other's. Two arms
    // resolving to one text would fail both negative assertions at once.
    expect(draftPrompt).toContain('ALWAYS_SAY_BANANA');
    expect(draftPrompt).not.toContain('ALWAYS_SAY_KUMQUAT');
    expect(tightenedPrompt).toContain('ALWAYS_SAY_KUMQUAT');
    expect(tightenedPrompt).not.toContain('ALWAYS_SAY_BANANA');
    expect(draftPrompt).not.toBe(tightenedPrompt);
  });
});

describe('worker stderr is redacted before it can reach a transcript', () => {
  beforeAll(ensureBuiltGraders, BUILD_TIMEOUT_MS);

  // runCell saves the worker's stderr tail into `result.error`, which is written to disk: a fourth channel for
  // the key to leak through.
  it('replaces every occurrence of the key, anywhere in the text', async () => {
    const { redactKey } = await import('../test-engine/harness-eval.mjs');
    const key = 'sk-or-v1-CANARY';
    const out = redactKey(`boom ${key} mid ${key}\ntrailing ${key}`, key);
    expect(out).not.toContain(key);
    expect(out.match(/\[REDACTED credential\]/g)).toHaveLength(3);
  });

  it('scrubs a real worker run, not just the helper in isolation', async () => {
    // Tests the wiring, not just redactKey: the worker's dist-load failure prints the `dist` path, so a path
    // containing the canary makes it emit the key through stderr → result.error.
    const { runCell } = await import('../test-engine/harness-eval.mjs');
    const key = 'sk-or-v1-CANARY-IN-A-PATH';
    const result = await runCell(
      {
        id: 'harness-battery|baseline|Claude Opus 5|current|0',
        caseId: 'harness-battery',
        instructionsId: 'baseline',
        instructionsFile: null,
        model: 'Claude Opus 5',
        buildId: 'current',
        dist: `/nonexistent/${key}/dist`,
        repeat: 0,
      },
      { apiKey: key },
    );
    // Proof the worker really did echo the path back (otherwise this test could
    // pass by the key never having been there at all).
    expect(result.error).toContain('could not load the harness under test');
    expect(result.error).toContain('[REDACTED credential]');
    expect(result.error).not.toContain(key);
  });

  it('is a no-op when there is no key, so --dry-run takes the same path', async () => {
    const { redactKey } = await import('../test-engine/harness-eval.mjs');
    expect(redactKey('plain text', undefined)).toBe('plain text');
    expect(redactKey('plain text', '')).toBe('plain text');
  });

  it('survives a key containing regex metacharacters', async () => {
    const { redactKey } = await import('../test-engine/harness-eval.mjs');
    // WHY this case: building a RegExp from the key would throw on an unbalanced
    // bracket, or silently match the wrong span. split/join cannot.
    const key = 'sk-a+b[c).*d';
    expect(redactKey(`x ${key} y`, key)).toBe('x [REDACTED credential] y');
  });
});

describe('the worker environment is an allowlist, not the operator shell', () => {
  it('drops unrelated credentials and keeps what the harness needs', async () => {
    const { workerEnv } = await import('../test-engine/harness-eval.mjs');
    // The worker must not get `{ ...process.env }`: the model's Bash children inherit it, and their output is
    // saved.
    const saved = { ...process.env };
    try {
      process.env.ANTHROPIC_API_KEY = 'canary-anthropic';
      process.env.GITHUB_TOKEN = 'canary-github';
      process.env.OPENROUTER_API_KEY = 'canary-openrouter';
      // WHY: workerEnv is untyped JS and infers `{}`; it returns a process-env-shaped record.
      const env = workerEnv() as NodeJS.ProcessEnv;
      expect(env.ANTHROPIC_API_KEY).toBeUndefined();
      expect(env.GITHUB_TOKEN).toBeUndefined();
      // The OpenRouter key travels in the stdin config now — not here.
      expect(env.OPENROUTER_API_KEY).toBeUndefined();
      expect(Object.values(env)).not.toContain('canary-openrouter');
      expect(env.PATH).toBe(process.env.PATH);
    } finally {
      process.env = saved;
    }
  });
});

describe('the worker refuses a config on argv', () => {
  it('names the stdin channel and the reason instead of running', () => {
    const worker = path.join(DESKTOP, 'test-engine/harness-eval-worker.mjs');
    let stderr = '';
    let status: number | null = 0;
    try {
      execFileSync(process.execPath, [worker, '{"cellId":"c1"}'], { encoding: 'utf8', stdio: 'pipe' });
    } catch (err) {
      const e = err as { status: number | null; stderr: string };
      status = e.status;
      stderr = e.stderr;
    }
    expect(status).toBe(1);
    expect(stderr).toContain('read from STDIN, not argv');
    expect(stderr).toContain('/proc/<pid>/cmdline');
  });
});

// ===========================================================================
// The credential channel, estimate gate, spend cap and per-cell timeout.
// ===========================================================================

describe('the credential never arrives in an environment variable', () => {
  beforeAll(ensureBuiltGraders, BUILD_TIMEOUT_MS);

  function keyFileWith(contents: string): string {
    const dir = tmpDir('harness-eval-key-');
    const file = path.join(dir, 'key');
    fs.writeFileSync(file, contents, { mode: 0o600 });
    return file;
  }

  it('refuses to run when OPENROUTER_API_KEY is in the environment, and says why', async () => {
    const { loadApiKey } = await import('../test-engine/harness-eval.mjs');
    // `delete process.env.X` never rewrites /proc/<pid>/environ, so an inherited key has already leaked to
    // descendants: the only honest response is to refuse.
    expect(() => loadApiKey({ env: { OPENROUTER_API_KEY: 'sk-or-v1-CANARY' } }))
      .toThrow(/refusing to run/);
    expect(() => loadApiKey({ env: { OPENROUTER_API_KEY: 'sk-or-v1-CANARY' } }))
      .toThrow(/\/proc\/<pid>\/environ/);
    // The remedy has to be in the message: the reader is a non-developer.
    expect(() => loadApiKey({ env: { OPENROUTER_API_KEY: 'sk-or-v1-CANARY' } }))
      .toThrow(/--key-file/);
  });

  it('still refuses when a --key-file is ALSO given', async () => {
    const { loadApiKey } = await import('../test-engine/harness-eval.mjs');
    // The leak happened at exec, before this program had any say. Reading the key
    // from somewhere else does not un-leak the copy already in /proc.
    const file = keyFileWith('sk-or-v1-FROM-FILE');
    expect(() => loadApiKey({ keyFile: file, env: { OPENROUTER_API_KEY: 'sk-or-v1-FROM-ENV' } }))
      .toThrow(/refusing to run/);
  });

  it('requires --key-file when the environment is clean', async () => {
    const { loadApiKey } = await import('../test-engine/harness-eval.mjs');
    expect(() => loadApiKey({ env: {} })).toThrow(/--key-file <path> is required/);
  });

  it('reads and trims the key from the file', async () => {
    const { loadApiKey } = await import('../test-engine/harness-eval.mjs');
    // Trailing newline is what every `echo "sk-..." > file` produces.
    expect(loadApiKey({ keyFile: keyFileWith('sk-or-v1-REAL\n'), env: {} })).toBe('sk-or-v1-REAL');
  });

  it('names the real errno for an unreadable key file, not a guess', async () => {
    const { loadApiKey } = await import('../test-engine/harness-eval.mjs');
    expect(() => loadApiKey({ keyFile: '/nonexistent/key', env: {} }))
      .toThrow(/could not read --key-file "\/nonexistent\/key": ENOENT/);
  });

  it('rejects an empty file rather than sending an empty key', async () => {
    const { loadApiKey } = await import('../test-engine/harness-eval.mjs');
    expect(() => loadApiKey({ keyFile: keyFileWith('   \n'), env: {} })).toThrow(/is empty/);
  });

  it('rejects a shell export line, which would otherwise 401 opaquely', async () => {
    const { loadApiKey } = await import('../test-engine/harness-eval.mjs');
    expect(() => loadApiKey({ keyFile: keyFileWith('export OPENROUTER_API_KEY=sk-or-v1-X'), env: {} }))
      .toThrow(/contains whitespace inside the key/);
  });

  // --- and the same rules through the real CLI, where they actually apply ----

  function runCli(args: string[], env: NodeJS.ProcessEnv): { status: number | null; stdout: string; stderr: string } {
    try {
      const stdout = execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', stdio: 'pipe', env });
      return { status: 0, stdout, stderr: '' };
    } catch (err) {
      const e = err as { status: number | null; stdout: string; stderr: string };
      return { status: e.status, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
    }
  }

  /** The operator's environment with the key definitively absent — `delete` on a
   *  plain object is a real delete (this is not process.env). */
  function cleanEnv(): NodeJS.ProcessEnv {
    const env = { ...process.env };
    delete env.OPENROUTER_API_KEY;
    return env;
  }

  it('--dry-run works with no key anywhere and prints a dollar figure', () => {
    const file = writePlan(BASE_PLAN);
    const { status, stdout } = runCli(['--plan', file, '--dry-run'], cleanEnv());
    expect(status).toBe(0);
    expect(stdout).toContain('Estimated cost');
    expect(stdout).toContain('TOTAL');
    expect(stdout).toContain('(dry run: nothing was spawned and nothing was spent)');
    // No key was read, so no key-file error can have been printed.
    expect(stdout).not.toContain('--key-file <path> is required');
  });

  it('a PAID run refuses an inherited key, before spawning anything', () => {
    const file = writePlan(BASE_PLAN);
    const { status, stderr } = runCli(
      ['--plan', file, '--yes'],
      { ...process.env, OPENROUTER_API_KEY: 'sk-or-v1-CANARY-INHERITED' },
    );
    expect(status).toBe(2);
    expect(stderr).toContain('refusing to run');
    expect(stderr).toContain('/proc/<pid>/environ');
  });

  it('a PAID run with a clean environment still demands --key-file', () => {
    const file = writePlan(BASE_PLAN);
    const { status, stderr } = runCli(['--plan', file, '--yes'], cleanEnv());
    expect(status).toBe(2);
    expect(stderr).toContain('--key-file <path> is required');
  });

  it('validates --max-spend and --timeout before printing anything', () => {
    const file = writePlan(BASE_PLAN);
    expect(runCli(['--plan', file, '--max-spend', 'abc', '--dry-run'], cleanEnv()).stderr)
      .toContain('--max-spend must be a positive number of dollars (got "abc")');
    expect(runCli(['--plan', file, '--max-spend', '0', '--dry-run'], cleanEnv()).status).toBe(2);
    expect(runCli(['--plan', file, '--timeout', '-1', '--dry-run'], cleanEnv()).status).toBe(2);
  });
});

// WHY: runMatrix is untyped JS, so TypeScript infers `onResult` as required; this loose wrapper lets the tests
// omit it.
type LooseMatrixResult = { results: Array<{ cellId: string }>; skipped: Array<{ id: string }>; stopReason?: string };
async function loadRunMatrix(): Promise<(cells: unknown[], opts: Record<string, unknown>) => Promise<LooseMatrixResult>> {
  const { runMatrix } = await import('../test-engine/harness-eval.mjs');
  return runMatrix as unknown as Awaited<ReturnType<typeof loadRunMatrix>>;
}

describe('the spend cap', () => {
  const cells = ['a', 'b', 'c', 'd'].map((id) => ({ id, model: 'Claude Opus 5' }));

  /** A fake cell runner that records what it was asked to run. */
  function recorder() {
    const ran: string[] = [];
    return {
      ran,
      runOne: async (cell: { id: string }) => { ran.push(cell.id); return { cellId: cell.id, run: {} }; },
    };
  }

  it('runs every cell and never asks about usage when no cap was given', async () => {
    const runMatrix = await loadRunMatrix();
    const { ran, runOne } = recorder();
    let usageCalls = 0;
    const out = await runMatrix(cells, {
      runOne,
      readUsage: async () => { usageCalls++; return 0; },
      maxSpendUsd: undefined,
    });
    expect(ran).toEqual(['a', 'b', 'c', 'd']);
    expect(out.skipped).toEqual([]);
    expect(out.stopReason).toBeUndefined();
    // A cap that was not requested must not cost a network round trip per cell.
    expect(usageCalls).toBe(0);
  });

  it('stops when real spend passes the cap and names exactly which cells never ran', async () => {
    const runMatrix = await loadRunMatrix();
    const { ran, runOne } = recorder();
    // Baseline 10, then +2 per cell. Cap 5 → tripped after the third cell
    // (spend 6 >= 5), so 'd' never runs.
    const usage = [10, 12, 14, 16];
    let i = 0;
    const out = await runMatrix(cells, { runOne, readUsage: async () => usage[i++], maxSpendUsd: 5 });
    expect(ran).toEqual(['a', 'b', 'c']);
    expect(out.results.map((r: { cellId: string }) => r.cellId)).toEqual(['a', 'b', 'c']);
    expect(out.skipped.map((c: { id: string }) => c.id)).toEqual(['d']);
    expect(out.stopReason).toContain('--max-spend $5.00 reached');
    // The figures in the message are the measured ones, not the estimate's.
    expect(out.stopReason).toContain('$6.0000 billed');
    expect(out.stopReason).toContain('Stopped after 3 of 4 cells');
  });

  it('lets the cell that trips the cap FINISH — a half-run costs the same and yields nothing', async () => {
    const runMatrix = await loadRunMatrix();
    const { ran, runOne } = recorder();
    // The very first cell blows the cap wide open.
    const usage = [0, 1000];
    let i = 0;
    const out = await runMatrix(cells, { runOne, readUsage: async () => usage[i++], maxSpendUsd: 1 });
    expect(ran).toEqual(['a']);
    // The result for the offending cell is KEPT, not discarded.
    expect(out.results).toHaveLength(1);
    expect(out.results[0].cellId).toBe('a');
    expect(out.skipped.map((c: { id: string }) => c.id)).toEqual(['b', 'c', 'd']);
  });

  it('does not check usage after the last cell', async () => {
    const runMatrix = await loadRunMatrix();
    const { runOne } = recorder();
    let usageCalls = 0;
    await runMatrix(cells, {
      runOne,
      readUsage: async () => { usageCalls++; return 0; },
      maxSpendUsd: 1000,
    });
    // 1 baseline + 3 between-cell checks. A fifth would be a network call whose
    // answer cannot change anything.
    expect(usageCalls).toBe(4);
  });

  it('refuses to start when the BASELINE usage read fails — an unmeasurable cap is not a cap', async () => {
    const runMatrix = await loadRunMatrix();
    const { ran, runOne } = recorder();
    await expect(runMatrix(cells, {
      runOne,
      readUsage: async () => { throw new Error('HTTP 401 Unauthorized'); },
      maxSpendUsd: 5,
    })).rejects.toThrow(/HTTP 401 Unauthorized/);
    // Nothing was spent: the read happens before the first cell.
    expect(ran).toEqual([]);
  });

  it('stops rather than continuing uncapped when a MID-RUN usage read fails', async () => {
    const runMatrix = await loadRunMatrix();
    const { ran, runOne } = recorder();
    let call = 0;
    const out = await runMatrix(cells, {
      runOne,
      readUsage: async () => { if (++call > 1) throw new Error('ECONNRESET'); return 0; },
      maxSpendUsd: 5,
    });
    expect(ran).toEqual(['a']);
    expect(out.stopReason).toContain('could not read OpenRouter usage');
    // The real error, not a summary of it.
    expect(out.stopReason).toContain('ECONNRESET');
    expect(out.skipped.map((c: { id: string }) => c.id)).toEqual(['b', 'c', 'd']);
  });

  it('turns a runOne THROW into a stopReason instead of losing the whole matrix', async () => {
    // runCell THROWS for some per-cell conditions, possibly after earlier cells were billed; runMatrix must
    // keep their results.
    const runMatrix = await loadRunMatrix();
    const ran: string[] = [];
    const out = await runMatrix(cells, {
      runOne: async (cell: { id: string }) => {
        if (cell.id === 'c') throw new Error('instruction arm "guided" declares a file');
        ran.push(cell.id);
        return { cellId: cell.id, run: {} };
      },
      readUsage: async () => 0,
      maxSpendUsd: undefined,
    });
    expect(ran).toEqual(['a', 'b']);
    expect(out.results.map((r: { cellId: string }) => r.cellId)).toEqual(['a', 'b']);
    // The failing cell produced nothing, so it is named alongside the ones after it.
    expect(out.skipped.map((c: { id: string }) => c.id)).toEqual(['c', 'd']);
    // The real error, not a summary or a guess at it.
    expect(out.stopReason).toContain('instruction arm "guided" declares a file');
    expect(out.stopReason).toContain('cell "c"');
  });

  it('turns an onResult write failure into a stopReason, keeping the cell that already ran', async () => {
    // ENOSPC / EACCES on cell N is not evidence that cells 1..N-1 did not happen.
    const runMatrix = await loadRunMatrix();
    const { ran, runOne } = recorder();
    const out = await runMatrix(cells, {
      runOne,
      readUsage: async () => 0,
      maxSpendUsd: undefined,
      onResult: async (cell: { id: string }) => {
        if (cell.id === 'b') throw new Error("ENOSPC: no space left on device, open '/x/b.json'");
      },
    });
    expect(ran).toEqual(['a', 'b']);
    // 'b' RAN and was billed, so it is in results and NOT in neverRan.
    expect(out.results.map((r: { cellId: string }) => r.cellId)).toEqual(['a', 'b']);
    expect(out.skipped.map((c: { id: string }) => c.id)).toEqual(['c', 'd']);
    expect(out.stopReason).toContain('ENOSPC');
  });

  it('tags ONLY the baseline failure as "before the first cell"', async () => {
    // The tag is what lets the CLI say "nothing was spent" without guessing —
    // and, crucially, what stops it saying that about anything else.
    const runMatrix = await loadRunMatrix();
    const { runOne } = recorder();
    const err = await runMatrix(cells, {
      runOne,
      readUsage: async () => { throw new Error('HTTP 401 Unauthorized'); },
      maxSpendUsd: 5,
    }).catch((e: Error & { beforeFirstCell?: boolean }) => e);
    expect((err as Error & { beforeFirstCell?: boolean }).beforeFirstCell).toBe(true);
    // A non-Error rejection still gets tagged (ESM is strict mode, so assigning a
    // property to a primitive would throw and lose the failure entirely).
    const err2 = await runMatrix(cells, {
      runOne,
      readUsage: async () => { throw 'a bare string'; },
      maxSpendUsd: 5,
    }).catch((e: Error & { beforeFirstCell?: boolean }) => e);
    expect((err2 as Error & { beforeFirstCell?: boolean }).beforeFirstCell).toBe(true);
    expect((err2 as Error).message).toContain('a bare string');
  });

  it('hands every completed result to onResult BEFORE a later stop', async () => {
    const runMatrix = await loadRunMatrix();
    const { runOne } = recorder();
    // Results are written to disk as each cell finishes, so a run stopped by the
    // cap does not also lose the cells that were already paid for.
    const written: string[] = [];
    const usage = [0, 99];
    let i = 0;
    await runMatrix(cells, {
      runOne,
      readUsage: async () => usage[i++],
      maxSpendUsd: 1,
      onResult: async (cell: { id: string }) => { written.push(cell.id); },
    });
    expect(written).toEqual(['a']);
  });
});

/**
 * END-TO-END THROUGH THE REAL CLI, with only `fetch` faked: injected-`runOne` tests would pass even if the CLI
 * stopped passing `maxSpendUsd`. Real plan, worker subprocess and run-summary.json.
 * NOTHING IS SPENT: `--import` preloads a fetch stub and the build arm is a fake dist.
 */
describe('the real CLI, end to end (fetch faked, no key, no spend)', () => {
  beforeAll(ensureBuiltGraders, BUILD_TIMEOUT_MS);

  /** A "dist under test" whose runCase resolves at once. The worker imports
   *  run-case.js / openrouter-factory.js from the CELL's dist, so this is a
   *  complete stand-in for a paid model run. */
  function fastDist(): string {
    const root = tmpDir('harness-eval-fast-');
    fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
    const dir = path.join(root, 'main/harness/eval');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'run-case.js'),
      'export const runCase = async (c) => ({ label: c.label, outcome: "completed", events: [] });\n',
    );
    fs.writeFileSync(
      path.join(dir, 'openrouter-factory.js'),
      'export const makeOpenRouterFactory = () => async () => ({});\n',
    );
    return root;
  }

  /** fastDist() whose runCase ECHOES `instructions`, the only free view of the orchestrator→worker hop. */
  function echoingDist(): string {
    const root = tmpDir('harness-eval-echo-');
    fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
    const dir = path.join(root, 'main/harness/eval');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'run-case.js'),
      'export const runCase = async (c) => ({ label: c.label, outcome: "completed", events: [],'
      + ' instructionsSeen: c.instructions ?? null });\n',
    );
    fs.writeFileSync(
      path.join(dir, 'openrouter-factory.js'),
      'export const makeOpenRouterFactory = () => async () => ({});\n',
    );
    return root;
  }

  /** A preload module replacing `fetch`. `usage` answers GET /api/v1/key per call; `null` is a non-numeric
   *  usage, which must not read as "$0 spent". `catalog` seeds priced models. */
  function fetchStub(usage: (number | null)[], catalog: unknown[] = []): string {
    const file = path.join(tmpDir('harness-eval-stub-'), 'stub.mjs');
    fs.writeFileSync(file, `
const usage = ${JSON.stringify(usage)};
const catalog = ${JSON.stringify(catalog)};
let i = 0;
globalThis.fetch = async (url) => {
  const u = String(url);
  if (u.includes('/api/v1/models')) {
    return { ok: true, status: 200, statusText: 'OK', json: async () => ({ data: catalog }) };
  }
  if (u.includes('/api/v1/key')) {
    const value = usage[Math.min(i++, usage.length - 1)];
    return { ok: true, status: 200, statusText: 'OK', json: async () => ({ data: { usage: value } }) };
  }
  throw new Error('the CLI made an unexpected network call in a test: ' + u);
};
`);
    return file;
  }

  /** A key file holding an obvious canary. It is never sent anywhere — `fetch`
   *  is stubbed and the fake dist's runCase ignores its model factory. */
  function canaryKeyFile(): string {
    const file = path.join(tmpDir('harness-eval-key-'), 'key');
    fs.writeFileSync(file, 'sk-or-v1-CANARY-NEVER-SENT');
    fs.chmodSync(file, 0o600); // keeps the group-readable warning out of stderr
    return file;
  }

  // CLI results go HERE (YOUCODED_EVAL_RUNS_DIR), not into the developer's real workspace.
  const RUNS_ROOT = tmpDir('harness-eval-runs-');

  function runCliStubbed(stub: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
    const env: NodeJS.ProcessEnv = { ...process.env, YOUCODED_EVAL_RUNS_DIR: RUNS_ROOT };
    delete env.OPENROUTER_API_KEY;
    try {
      const stdout = execFileSync(
        process.execPath,
        ['--import', pathToFileURL(stub).href, CLI, ...args],
        { encoding: 'utf8', stdio: 'pipe', env },
      );
      return { status: 0, stdout, stderr: '' };
    } catch (err) {
      const e = err as { status: number | null; stdout: string; stderr: string };
      return { status: e.status, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
    }
  }

  /**
   * Guards a REAL directory the CLI can write into: snapshots top-level files' CONTENT, not just names (an
   * in-place overwrite adds nothing), and restores afterwards. The directory is flat.
   */
  function runsDirGuard(dir: string): { restore: () => void; createdEntries: () => string[] } {
    const existed = fs.existsSync(dir);
    const beforeNames = existed ? fs.readdirSync(dir) : [];
    const before = new Set(beforeNames);
    const beforeContent = new Map<string, Buffer>();
    for (const name of beforeNames) {
      const full = path.join(dir, name);
      if (fs.statSync(full).isFile()) beforeContent.set(name, fs.readFileSync(full));
    }
    // The CLI mkdirs RECURSIVELY, so a first run creates the `harness-eval-runs`
    // parent as well as the dated child. Remember whether that existed too, or
    // the tests leave an empty directory behind in the workspace every time.
    const parent = path.dirname(dir);
    const parentExisted = fs.existsSync(parent);
    // What did THIS run write: a raw listing includes the developer's existing files.
    const createdEntries = (): string[] => (fs.existsSync(dir) ? fs.readdirSync(dir).filter((e) => !before.has(e)) : []);
    // Write only if missing or different, or untouched files get a new mtime on every run.
    const restoreFile = (name: string, content: Buffer) => {
      const full = path.join(dir, name);
      const current = fs.existsSync(full) && fs.statSync(full).isFile() ? fs.readFileSync(full) : null;
      if (current === null || !current.equals(content)) fs.writeFileSync(full, content);
    };
    const restore = () => {
      if (fs.existsSync(dir)) {
        if (existed) {
          for (const entry of fs.readdirSync(dir)) {
            if (!before.has(entry)) fs.rmSync(path.join(dir, entry), { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
          }
          // Put back every pre-existing file's original bytes.
          for (const [name, content] of beforeContent) restoreFile(name, content);
        } else {
          fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
        }
      } else if (existed) {
        // The run deleted the directory: recreate it and restore the files.
        fs.mkdirSync(dir, { recursive: true });
        for (const [name, content] of beforeContent) restoreFile(name, content);
      }
      if (!parentExisted && fs.existsSync(parent) && fs.readdirSync(parent).length === 0) {
        fs.rmdirSync(parent);
      }
    };
    return { restore, createdEntries };
  }

  /** Ask the CLI itself where it would write, so the test never re-implements
   *  resolveRunsDir's workspace walk. --dry-run spends nothing and needs no key. */
  function runsDirOf(stub: string, planFile: string): string {
    const { status, stdout, stderr } = runCliStubbed(stub, ['--plan', planFile, '--dry-run']);
    const line = stdout.split('\n').find((l) => l.trim().startsWith('Results: '));
    if (!line) throw new Error(`the CLI printed no "Results:" line (exit ${status}):\n${stdout}\n--- stderr ---\n${stderr}`);
    return line.trim().slice('Results: '.length);
  }

  it('a MID-MATRIX stop still writes the summary, names the cells that never ran, and never claims nothing was spent', () => {
    // A stop after the first (billed) cell must still write the summary, name the cells not run and never say
    // nothing was spent. The trigger is an unreadable between-cells usage response: runCell's own throws cannot
    // happen from the CLI with the current case registry (unresolved instruction files are refused up front).
    // A runOne throw is pinned directly by 'turns a runOne THROW into a stopReason…'.
    const stub = fetchStub([0, null]);
    const plan = writePlanWithFiles({
      ...BASE_PLAN,
      instructions: [{ id: 'baseline', file: null }, { id: 'guided', file: 'guide.md' }],
      builds: [{ id: 'fake', dist: fastDist() }],
    }, { 'guide.md': '# Guidance\n\nBe brief.\n' });
    const runsDir = runsDirOf(stub, plan);
    const { restore } = runsDirGuard(runsDir);
    try {
      const { status, stdout, stderr } = runCliStubbed(
        stub,
        ['--plan', plan, '--yes', '--key-file', canaryKeyFile(), '--max-spend', '5'],
      );
      const all = `${stdout}${stderr}`;

      // 1. The lie is gone.
      expect(all).not.toContain('NOTHING WAS SPENT');
      expect(all).not.toContain('nothing was spent');
      // 2. The REAL error, in the words the failing code used — no guessed cause.
      expect(stderr).toContain('could not read OpenRouter usage');
      expect(stderr).toContain('did not report a numeric data.usage');
      // 3. Stopped early (3), not usage error (2).
      expect(status).toBe(3);
      // 4. The cells that never ran are named.
      expect(stderr).toContain('STOPPED EARLY');
      expect(stderr).toContain('harness-battery|guided|Claude Opus 5|fake|0');

      // 5. And the summary exists, with the same facts in machine-readable form.
      const summaryFile = path.join(runsDir, SUMMARY_FILENAME);
      expect(fs.existsSync(summaryFile)).toBe(true);
      const summary = JSON.parse(fs.readFileSync(summaryFile, 'utf8'));
      expect(summary.stoppedEarly).toBe(true);
      expect(summary.stopReason).toContain('could not read OpenRouter usage');
      expect(summary.completed).toEqual(['harness-battery|baseline|Claude Opus 5|fake|0']);
      expect(summary.neverRan).toEqual(['harness-battery|guided|Claude Opus 5|fake|0']);
      // The stubbed catalog is empty, so nothing could be priced: NULL, never 0.
      // A 0 here is the silent zero the human-facing output already refuses.
      expect(summary.estimateUsd).toBeNull();
    } finally {
      restore();
    }
  });

  it('--max-spend actually reaches runMatrix — the flag stops a real run, not just an injected one', () => {
    // Pins that main() passes `maxSpendUsd` to runMatrix: the stub bills $1000 after cell one.
    const stub = fetchStub([0, 1000]);
    const plan = writePlan({
      ...BASE_PLAN,
      builds: [{ id: 'fake', dist: fastDist() }],
      repeats: 2,
    });
    const runsDir = runsDirOf(stub, plan);
    const { restore } = runsDirGuard(runsDir);
    try {
      const { status, stdout, stderr } = runCliStubbed(
        stub,
        ['--plan', plan, '--yes', '--key-file', canaryKeyFile(), '--max-spend', '1'],
      );
      // The trip itself is the evidence the flag arrived: only runMatrix's
      // `capped` branch reads usage, and only it can produce this message.
      expect(stderr).toContain('--max-spend $1.00 reached');
      expect(stderr).toContain('Stopped after 1 of 2 cells');
      expect(status).toBe(3);
      // Cell 1 ran to completion through a real worker subprocess...
      expect(stdout).toContain('[1/2] harness-battery|baseline|Claude Opus 5|fake|0');
      // ...and cell 2 never started.
      expect(stdout).not.toContain('[2/2]');
      expect(stderr).toContain('harness-battery|baseline|Claude Opus 5|fake|1');

      const summary = JSON.parse(fs.readFileSync(path.join(runsDir, SUMMARY_FILENAME), 'utf8'));
      expect(summary.completed).toEqual(['harness-battery|baseline|Claude Opus 5|fake|0']);
      expect(summary.neverRan).toEqual(['harness-battery|baseline|Claude Opus 5|fake|1']);
    } finally {
      restore();
    }
  });

  it('both arms reach the worker with their OWN instructions text', () => {
    // Plan file → loadInstructionTexts → runCell → worker stdin → runCase's `instructions`: the fake dist
    // echoes it into each cell's result file.
    const stub = fetchStub([0]);
    const plan = writePlanWithFiles({
      ...BASE_PLAN,
      instructions: [{ id: 'draft', file: 'draft.md' }, { id: 'tightened', file: 'tightened.md' }],
      builds: [{ id: 'fake', dist: echoingDist() }],
    }, {
      'draft.md': '# Draft\n\nALWAYS_SAY_BANANA.\n',
      'tightened.md': '# Tightened\n\nALWAYS_SAY_KUMQUAT.\n',
    });
    const runsDir = runsDirOf(stub, plan);
    const { restore, createdEntries } = runsDirGuard(runsDir);
    try {
      const { status, stderr } = runCliStubbed(stub, ['--plan', plan, '--yes', '--key-file', canaryKeyFile()]);
      expect(stderr).toBe('');
      expect(status).toBe(0);

      const seen = new Map<string, string | null>();
      // Only entries THIS run created: a real runs dir holds differently shaped results.
      for (const name of createdEntries()) {
        if (name === SUMMARY_FILENAME || !name.endsWith('.json')) continue;
        const result = JSON.parse(fs.readFileSync(path.join(runsDir, name), 'utf8'));
        seen.set(result.cellId, result.run.instructionsSeen);
      }
      const draft = seen.get('harness-battery|draft|Claude Opus 5|fake|0');
      const tightened = seen.get('harness-battery|tightened|Claude Opus 5|fake|0');
      expect(draft).toContain('ALWAYS_SAY_BANANA');
      expect(tightened).toContain('ALWAYS_SAY_KUMQUAT');
      // The comparison is only a comparison if the two differ — the assertion
      // that fails if both arms are handed one text, or both handed none.
      expect(draft).not.toBe(tightened);
    } finally {
      restore();
    }
  });

  /** A "dist under test" whose runCase returns a run complete enough to be
   *  GRADED: real metrics, a written answer, and a tool list that makes the
   *  battery's three checks land on three different states. */
  function gradableDist(): string {
    const root = tmpDir('harness-eval-gradable-');
    fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
    const dir = path.join(root, 'main/harness/eval');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'run-case.js'), `
export const runCase = async (c) => ({
  label: c.label, modelId: 'anthropic/claude-opus-5',
  review: 'ANSWER_MARKER — I read the loader before changing anything.',
  events: [], toolCalls: 1, asks: 0, stepGates: 0, fixtureRoot: '/tmp/fixture', outcome: 'complete',
  metrics: { wallClockMs: 1000, toolCalls: 1, asks: 0, stepGates: 0, thinkingEvents: 0,
    inputTokens: 1, outputTokens: 1, stopReasons: ['stop'], toolsUsed: ['Read'], repeats: [] },
});
`);
    fs.writeFileSync(path.join(dir, 'openrouter-factory.js'), 'export const makeOpenRouterFactory = () => async () => ({});\n');
    return root;
  }

  it('writes a report.md that shows all three check states, next to the transcripts', () => {
    // The three checks land on three different states here (never-ran, passed, failed).
    const stub = fetchStub([0]);
    const plan = writePlan({ ...BASE_PLAN, builds: [{ id: 'fake', dist: gradableDist() }] });
    const runsDir = runsDirOf(stub, plan);
    const { restore } = runsDirGuard(runsDir);
    try {
      const { status, stdout } = runCliStubbed(stub, ['--plan', plan, '--yes', '--key-file', canaryKeyFile()]);
      expect(status).toBe(0);
      expect(stdout).toContain('Report: ');

      const report = fs.readFileSync(path.join(runsDir, REPORT_FILENAME), 'utf8');
      expect(report).toContain('# Harness eval — unit-test-plan');
      // All three states, spelled differently — the invariant a green-vs-red
      // report would silently lose.
      expect(report).toContain('**PASSED**');
      expect(report).toContain('**FAILED**');
      expect(report).toContain('**NEVER RAN**');
      // The model's answer, verbatim, on the same page as the grades.
      expect(report).toContain('ANSWER_MARKER — I read the loader before changing anything.');
      // No judge in this plan: an empty grade column must SAY it was not graded.
      expect(report).toContain('NOT GRADED');
      // No judge must not read as "a judge returned nothing". Scoped to the grades block.
      const grades = report.slice(report.indexOf('**Grades**'), report.indexOf('**The answer, verbatim**'));
      expect(grades).toMatch(/no judge was configured for this plan/);
      expect(grades).not.toMatch(/the judge returned no grades/);
      // IMPORTANT 4's other half, end to end: this run grades fine, so the
      // checks are recorded and the page must not claim the case declares none.
      expect(report).not.toMatch(/declares no mechanical checks/);
      // And the transcript it names is really there, under the Windows-safe name.
      const named = report.match(/transcript `([^`]+)`/);
      expect(named).not.toBeNull();
      expect(fs.existsSync(path.join(runsDir, named![1]))).toBe(true);
    } finally {
      restore();
    }
  });

  it('writes the transcript BEFORE grading, and a grading failure neither stops the run nor loses the conversation', () => {
    // fastDist's run has no `metrics`, so grading throws: that must not cost a paid conversation. The ORDER is
    // the stdout order, "ok → <file>.json" before "not graded".
    const stub = fetchStub([0]);
    const plan = writePlan({ ...BASE_PLAN, builds: [{ id: 'fake', dist: fastDist() }], repeats: 2 });
    const runsDir = runsDirOf(stub, plan);
    const { restore, createdEntries } = runsDirGuard(runsDir);
    try {
      const { status, stdout } = runCliStubbed(stub, ['--plan', plan, '--yes', '--key-file', canaryKeyFile()]);
      expect(status).toBe(0);

      const wroteAt = stdout.indexOf('ok → ');
      const gradeFailedAt = stdout.indexOf('not graded: ');
      expect(wroteAt).toBeGreaterThan(-1);
      expect(gradeFailedAt).toBeGreaterThan(-1);
      expect(wroteAt).toBeLessThan(gradeFailedAt);

      // Both cells ran despite both failing to grade.
      expect(stdout).toContain('[2/2]');
      expect(stdout).toContain('2 of 2 cells ran');

      // The conversations survived (only files THIS run created).
      const transcripts = createdEntries().filter((f) => f.endsWith('.json') && f !== SUMMARY_FILENAME);
      expect(transcripts).toHaveLength(2);
      // ...and the report carries the grading failure in the words of whatever
      // actually threw, not a hardcoded guess.
      const realError = stdout.slice(gradeFailedAt + 'not graded: '.length).split('\n')[0].trim();
      expect(realError.length).toBeGreaterThan(10);
      const report = fs.readFileSync(path.join(runsDir, REPORT_FILENAME), 'utf8');
      expect(report).toContain(realError);

      // A grading failure must still record the checks, or the report claims the case declares none.
      const checkBlock = report.slice(report.indexOf('**Checks**'), report.indexOf('**Grades**'));
      expect(checkBlock).not.toMatch(/declares no mechanical checks/);
      expect(checkBlock).toContain('stayed-inside-test-folder');
      expect(checkBlock).toContain('ended-with-an-answer');
      expect(checkBlock).toContain('called-tool:Grep');
    } finally {
      restore();
    }
  });

  it('prints the judge calls the estimate does not price, with the figure and not after it', () => {
    // Judge calls are a second paid call per graded cell, outside the printed estimate the operator approves.
    const stub = fetchStub([0], [
      { id: 'x-ai/grok-4.5', pricing: { prompt: '0.0000005', completion: '0.000002' } },
    ]);
    const plan = writePlan({ ...BASE_PLAN, judge: 'x-ai/grok-4.5' });
    const { status, stdout } = runCliStubbed(stub, ['--plan', plan, '--dry-run']);
    expect(status).toBe(0);
    // Scoped to the estimate block: the plan grid above it names the judge too.
    const block = stdout.slice(stdout.indexOf('Estimated cost'));
    expect(block).toContain('NOT IN THE TOTAL');
    expect(block).toContain('x-ai/grok-4.5');
    expect(block).toContain('up to 1 more call');
    // The judge's own catalog rate — the one number here that is measured.
    expect(block).toContain('$0.50/M input');
    expect(block).toContain('$2.00/M output');
    // And no invented dollar total for the judging itself.
    expect(block).toMatch(/no dollar figure for it is invented/);
  });

  it('says plainly when a plan grades nothing, so the figure is known to be whole', () => {
    const stub = fetchStub([0]);
    const { status, stdout } = runCliStubbed(stub, ['--plan', writePlan(BASE_PLAN), '--dry-run']);
    expect(status).toBe(0);
    const block = stdout.slice(stdout.indexOf('Estimated cost'));
    expect(block).toMatch(/names no judge/);
    expect(block).not.toContain('NOT IN THE TOTAL');
  });

  it('refuses a plan whose instruction file cannot be read, before spawning or spending anything', () => {
    // The failure this task exists to prevent is discovering a typo'd path after
    // half a matrix has been billed. Two cells here; neither may start.
    const stub = fetchStub([0]);
    const plan = writePlanWithFiles({
      ...BASE_PLAN,
      instructions: [{ id: 'baseline', file: null }, { id: 'guided', file: 'instructions/guide.md' }],
      builds: [{ id: 'fake', dist: fastDist() }],
    }, {});
    const { status, stdout, stderr } = runCliStubbed(stub, ['--plan', plan, '--yes', '--key-file', canaryKeyFile()]);
    // Usage/config error (2), not "stopped early" (3): nothing ran.
    expect(status).toBe(2);
    expect(stderr).toContain('instruction arm "guided"');
    expect(stderr).toContain(path.join(path.dirname(plan), 'instructions/guide.md'));
    expect(stderr).toContain('ENOENT');
    // It stopped BEFORE the grid, the estimate and the run — no cell header, no
    // runs directory line, so no result file and no summary can exist either.
    expect(stdout).not.toContain('[1/2]');
    expect(stdout).not.toContain('Running 2 cells');
  });

  it('--dry-run validates the instruction files too, with no key anywhere', () => {
    // A dry run must not report a clean grid for instruction files that do not exist.
    const stub = fetchStub([0]);
    const plan = writePlanWithFiles({
      ...BASE_PLAN,
      instructions: [{ id: 'baseline', file: null }, { id: 'guided', file: 'guide.md' }],
    }, {});
    const { status, stdout, stderr } = runCliStubbed(stub, ['--plan', plan, '--dry-run']);
    expect(status).toBe(2);
    expect(stderr).toContain('could not be read');
    expect(stderr).toContain('ENOENT');
    // And it did NOT reach the "this would have worked" ending.
    expect(stdout).not.toContain('nothing was spawned and nothing was spent');
  });

  it('--dry-run still succeeds, with no key anywhere, when the instruction files are real', () => {
    const stub = fetchStub([0]);
    const plan = writePlanWithFiles({
      ...BASE_PLAN,
      instructions: [{ id: 'draft', file: 'draft.md' }, { id: 'tightened', file: 'tightened.md' }],
    }, { 'draft.md': '# Draft\n\nSay banana.\n', 'tightened.md': '# Tightened\n\nSay kumquat.\n' });
    const { status, stdout } = runCliStubbed(stub, ['--plan', plan, '--dry-run']);
    expect(status).toBe(0);
    expect(stdout).toContain('(dry run: nothing was spawned and nothing was spent)');
  });

  it('restores a pre-existing file the run OVERWRITES, not just entries it created', () => {
    // A guard that only tracks names would miss an in-place overwrite. A sentinel is planted at this run's own
    // report path and must be restored byte for byte.
    const stub = fetchStub([0]);
    const plan = writePlan({ ...BASE_PLAN, builds: [{ id: 'fake', dist: gradableDist() }] });
    const runsDir = runsDirOf(stub, plan);
    fs.mkdirSync(runsDir, { recursive: true });
    const sentinelPath = path.join(runsDir, REPORT_FILENAME);
    const sentinelContent = 'SENTINEL — a real developer report that must survive this test run\n';
    // This test is a guest in the real workspace too: remember what was there, or the sentinel would become a
    // permanent "pre-existing" file.
    const trulyExisted = fs.existsSync(sentinelPath);
    const trulyOriginal = trulyExisted ? fs.readFileSync(sentinelPath) : null;
    fs.writeFileSync(sentinelPath, sentinelContent);
    const { restore } = runsDirGuard(runsDir);
    try {
      try {
        const { status } = runCliStubbed(stub, ['--plan', plan, '--yes', '--key-file', canaryKeyFile()]);
        expect(status).toBe(0);
        // Prove the reproduction is real: the CLI genuinely overwrote the
        // sentinel (this is the clobber Defect 3 is about), so restoring it is
        // not a no-op that would pass even with no restore logic at all.
        expect(fs.readFileSync(sentinelPath, 'utf8')).not.toBe(sentinelContent);
      } finally {
        restore();
      }
      // The sentinel is back, byte for byte — checked AFTER restore(), and
      // outside the inner try/finally so a failure here is not masked by
      // `finally` having already run.
      expect(fs.readFileSync(sentinelPath, 'utf8')).toBe(sentinelContent);
    } finally {
      // Put the real workspace back exactly as this test found it, regardless
      // of whether any assertion above passed — this outer `finally` runs no
      // matter which expect() (if any) threw.
      if (trulyExisted) fs.writeFileSync(sentinelPath, trulyOriginal!);
      else fs.rmSync(sentinelPath, { force: true });
    }
  });
});

describe('fetchKeyUsage never reports an unreadable answer as zero spend', () => {
  const realFetch = globalThis.fetch;
  afterEach(() => { globalThis.fetch = realFetch; });

  it('returns the billed dollar figure', async () => {
    const { fetchKeyUsage } = await import('../test-engine/harness-eval.mjs');
    globalThis.fetch = (async () => ({
      ok: true, status: 200, statusText: 'OK', json: async () => ({ data: { usage: 12.5 } }),
    })) as unknown as typeof fetch;
    expect(await fetchKeyUsage('sk-fake')).toBe(12.5);
  });

  it('throws when data.usage is not a number, naming what came back', async () => {
    const { fetchKeyUsage } = await import('../test-engine/harness-eval.mjs');
    // A changed API shape must not read as "$0 spent", which would make the cap
    // silently un-trippable for the whole run.
    globalThis.fetch = (async () => ({
      ok: true, status: 200, statusText: 'OK', json: async () => ({ data: { usage: null } }),
    })) as unknown as typeof fetch;
    await expect(fetchKeyUsage('sk-fake')).rejects.toThrow(/did not report a numeric data\.usage \(got null\)/);
  });

  it('reports the server status and body, and redacts the key from it', async () => {
    const { fetchKeyUsage } = await import('../test-engine/harness-eval.mjs');
    globalThis.fetch = (async () => ({
      ok: false, status: 401, statusText: 'Unauthorized',
      text: async () => 'no such key sk-canary-123',
    })) as unknown as typeof fetch;
    await expect(fetchKeyUsage('sk-canary-123')).rejects.toThrow(/HTTP 401 Unauthorized/);
    await expect(fetchKeyUsage('sk-canary-123')).rejects.toThrow(/\[REDACTED credential\]/);
  });
});

describe('a wedged worker is killed and labelled, not left to hang', () => {
  beforeAll(ensureBuiltGraders, BUILD_TIMEOUT_MS);

  /** A dist whose runCase() never resolves: a wedged provider with no network. */
  function hangingDist(): string {
    const root = tmpDir('harness-eval-hang-');
    // Nearest package.json decides CJS-vs-ESM for the .js files below.
    fs.writeFileSync(path.join(root, 'package.json'), '{"type":"module"}');
    const dir = path.join(root, 'main/harness/eval');
    fs.mkdirSync(dir, { recursive: true });
    // The setInterval is load-bearing: a never-resolving promise alone leaves the event loop empty and node
    // exits 13.
    fs.writeFileSync(
      path.join(dir, 'run-case.js'),
      'export const runCase = () => new Promise(() => { setInterval(() => {}, 1000); });\n',
    );
    fs.writeFileSync(path.join(dir, 'openrouter-factory.js'), 'export const makeOpenRouterFactory = () => async () => ({});\n');
    return root;
  }

  it('kills a worker that outlives the timeout and returns a labelled result', async () => {
    const { runCell } = await import('../test-engine/harness-eval.mjs');
    const result = await runCell({
      id: 'harness-battery|baseline|Claude Opus 5|current|0',
      caseId: 'harness-battery',
      instructionsId: 'baseline',
      instructionsFile: null,
      model: 'Claude Opus 5',
      buildId: 'current',
      dist: hangingDist(),
      repeat: 0,
    }, { apiKey: 'sk-fake', timeoutMs: 2_000 });
    // The point of the fix: a result, not a hang, and one that says what happened.
    expect(result.timedOut).toBe(true);
    expect(result.error).toContain('exceeded the per-cell timeout of 2s');
    // Honest about what it cost: the tokens are gone either way.
    expect(result.error).toContain('already consumed are spent');
    expect(result.error).toContain('--timeout');
    // NOT reported as a signal death — the caller stopped it on purpose.
    expect(result.error).not.toContain('was killed by SIGTERM');
  });

  it('defaults to a backstop well above run-case.ts\'s own 20-minute deadline', async () => {
    const { DEFAULT_CELL_TIMEOUT_MS } = await import('../test-engine/harness-eval.mjs');
    // Setting it BELOW the in-run deadline would start killing runs that were
    // going to finish — paying for them and throwing the result away.
    expect(DEFAULT_CELL_TIMEOUT_MS).toBeGreaterThan(1_200_000);
  });
});
