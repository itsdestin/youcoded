import { configDefaults, defineConfig, type UserWorkspaceConfig } from 'vitest/config';
import fs from 'fs';
import path from 'path';
import os from 'os';
import react from '@vitejs/plugin-react';
import { createRequire } from 'node:module';

// Same libraries the app build uses (scripts/patch-markdown-speed.js).
createRequire(import.meta.url)('./scripts/patch-markdown-speed.js').applyMarkdownSpeedPatch();

// A throwaway HOME and temp folder for each run, created and removed by tests/global-setup.ts.
// HOME: the real ~/.claude is the running app's live state, and a module can resolve it at import time
// without the test ever naming it. Temp: most tests leave folders behind, and /tmp is often memory.
// Per run (the vitest main process's pid), because checkouts test at the same time and must not delete
// each other's. Nothing is created here: knip also imports this file.
// realpath: on Windows os.tmpdir() can be an 8.3 short name, which never equals a path the app resolved.
const TMP_REAL = (() => { try { return fs.realpathSync.native(os.tmpdir()); } catch { return os.tmpdir(); } })();
const TEST_HOME = path.join(TMP_REAL, `youcoded-vitest-home-${process.pid}`);
// Short on purpose: a socket path may be 104 bytes on macOS and a file path 260 on Windows, and macOS's own
// temp folder already takes 57.
const TEST_TMP = path.join(process.platform === 'darwin' ? '/private/tmp' : TMP_REAL, `yt${process.pid}`);
process.env.YOUCODED_TEST_HOME = TEST_HOME;
process.env.YOUCODED_TEST_TMP = TEST_TMP;

// Where `node_modules` REALLY is. In a worktree it is usually a hardlink farm
// (`cp -al`) and this equals the path below it; if someone symlinks it to the
// main checkout instead, this is the main checkout's path — outside this
// project root.
//
// WHY THAT MATTERS (fixed 2026-09-02): Vite resolves through the symlink to the
// real path, then its dev-server file guard denies anything outside the project
// root. The only imports that go through that guard are Vite-transformed asset
// URLs — `highlight.js/styles/github-dark.css?inline`, which theme-context.tsx
// imports — so the failure is not "cannot find module" but
// `Denied ID .../github-dark.css?inline`, thrown at MODULE LOAD. Measured in a
// symlinked worktree on this tree: 60 of 84 related test files failed to load,
// 0 test assertions failed, and the summary read "60 failed" with no hint that
// the cause was the checkout's plumbing rather than the diff. Naming the real
// directory here makes the guard allow it.
//
// This does NOT make a symlinked node_modules safe — `npm ci` and Gradle's
// bundleWebUi still follow it and empty the SHARED copy (workspace CLAUDE.md).
// `cp -al` remains the convention; scripts/verify.sh says so out loud when it
// sees a symlink. This only stops the test runner from lying about why it failed.
const NODE_MODULES = path.join(__dirname, 'node_modules');
const NODE_MODULES_REAL = fs.existsSync(NODE_MODULES)
  ? fs.realpathSync(NODE_MODULES)
  : NODE_MODULES;

// Test options every project shares. WHY a const rather than root-level
// `test` options: see the projects comment in the config below.
const SHARED_TEST = {
  globalSetup: ['tests/global-setup.ts'],
  // Per-file DOM shims (ResizeObserver). Inert under the 'node' environment —
  // the file checks for `window` before touching anything.
  // setup-waitfor.ts supplies the vi.waitFor/waitUntil default timeout that
  // vitest has no config option for (its own default is 1s, which the 30s
  // testTimeout below does NOT cover). See that file for the failure it fixes.
  setupFiles: ['tests/setup-disk.ts', 'tests/setup-dom.ts', 'tests/setup-waitfor.ts', 'tests/setup-mesh-temp-cleanup.ts', 'tests/setup-fake-suspend.ts'],
  // Node is the default; a test that needs DOM APIs opts in PER FILE with a
  // `// @vitest-environment jsdom` docblock on line 1.
  //
  // This used to also carry `environmentMatchGlobs: [['tests/**/*.tsx','jsdom']]`
  // with a comment promising .tsx files got jsdom automatically. Vitest 4
  // REMOVED that option — it is absent from the shipped type defs and is
  // silently ignored, with no deprecation warning — so the promise had been
  // false since the v4 bump while reading as true. Verified 2026-07-26: a new
  // tests/*.tsx file died on `document is not defined` until the docblock was
  // added, and the two .tsx files that lacked one then (Button.test.tsx, and a
  // source-text check since merged into chat-list-drawer.test.tsx) passed in the
  // node environment.
  // Don't reinstate it; use `test.projects` if per-glob environments are ever
  // wanted again.
  environment: 'node',
  // WHY 30s and not vitest's 5s default: this suite is not all unit tests.
  // A dozen files import 4,000-line main-process modules, spawn child
  // processes, or drive a real HarnessSession through hundreds of scripted
  // steps. Measured in isolation on a 32-core box (2026-08-28):
  // remote-server 4.9s, engine-supervisor 4.5s, mcp-startup-wiring 2.7s for
  // the whole FILE — so a single heavy test in one of them sits within a
  // rounding error of the 5s per-test budget before any contention. Under a
  // parallel run they crossed it constantly, always at exactly 5000ms, and
  // always in a DIFFERENT file, which is the tell. The cost of this being
  // generous is that a genuinely hung test takes 30s to report instead of
  // 5s; the cost of it being tight was four agents in one afternoon
  // re-running suites to tell a real regression from noise, and one nearly
  // dismissing another agent's genuine breakage as flake.
  testTimeout: 30_000,
  hookTimeout: 30_000,
  // test-engine/*.mjs are plain-Node CLIs (harness-eval, its worker, the
  // review runner) that tests import in-process. WHY they must load NATIVELY
  // instead of through vite's module runner: they `import()` compiled dist/
  // modules by absolute path, and vite intercepts every dynamic import inside
  // a module it serves. On Linux that interception happened to work; on
  // Windows CI the file:// URL form Node itself requires (pathToFileURL, the
  // 2026-08-16 fix for ERR_UNSUPPORTED_ESM_URL_SCHEME) came back out of the
  // runner as "SyntaxError: Invalid or unexpected token" for all 60 tests
  // touching the CLI. Externalizing hands the file to Node's own loader —
  // the same path production takes — so the CLI's imports behave identically
  // in tests and at the terminal. (harness-eval-orchestrator.test.ts already
  // notes that the runner made require()/import() module identity diverge;
  // this removes that divergence too.)
  server: {
    deps: {
      external: [/[\\/]test-engine[\\/][^\\/]+\.mjs$/],
    },
  },
  alias: {
    // Stub Electron APIs so main-process imports don't crash in Node.js
    electron: path.resolve(__dirname, 'tests/__mocks__/electron.ts'),
  },
  // Both vars: os.homedir() consults HOME on POSIX and USERPROFILE on Windows.
  // YOUCODED_REAL_HOME lets the isolation guard prove the redirect actually
  // moved (it cannot read the original HOME once overridden).
  env: {
    // WHY: the release workflow runs this suite AFTER stamping the build official, so a
    // test that boots the backend would otherwise send real analytics check-ins.
    // analytics-service.test.ts clears it for the cases that exercise sending.
    YOUCODED_NO_ANALYTICS: '1',
    HOME: TEST_HOME,
    USERPROFILE: TEST_HOME,
    TMPDIR: TEST_TMP,
    TEMP: TEST_TMP,
    TMP: TEST_TMP,
    YOUCODED_REAL_HOME: os.homedir(),
    // Lets tests and globalSetup name the sandbox without re-deriving it
    // (the pid suffix means re-deriving in a worker would get it wrong).
    YOUCODED_TEST_HOME: TEST_HOME,
  },
} satisfies UserWorkspaceConfig['test'];

/** Tests of Destin's personal pages (see the 'unit' project's exclude). */
export const PERSONAL_PAGES = 'tests/personal-pages/**';

/** One test project: SHARED_TEST plus its own files and options. */
export function project(test: NonNullable<UserWorkspaceConfig['test']>): UserWorkspaceConfig {
  return {
    // Fix: include the React plugin so TSX test files (JSX transform) compile correctly
    plugins: [react()],
    server: { fs: { allow: [__dirname, NODE_MODULES_REAL] } },
    test: { ...SHARED_TEST, ...test },
  };
}

export default defineConfig({
  test: {
    // One project, built by project() (SHARED_TEST plus its own files), not `extends: true`, which re-loads this whole file
    // per project.
    //
    // WHY no separate 'render-cost' project any more (one-core merge, 2026-10-04): master ran its CPU-time RATIO pins alone,
    // after the parallel suite, with gc() between mounts. The stack had already replaced those ratios with COUNTED work
    // (tests/CommentsMargin.test.tsx, tests/ReadingHighlights.test.tsx), which does not move with machine load, so there is
    // nothing left to isolate. The elden-ring fixture case is among the counted ones.
    projects: [
      project({
        name: 'unit',
        include: ['tests/**/*.{test,spec}.{ts,tsx}', 'src/**/*.{test,spec}.{ts,tsx}'],
        // WHY: Destin's hand-installed Home and Money pages never ship in the app (decision 2026-11-01), so their
        // tests don't run on every app change. They run with `npm run test:personal-pages`
        // (vitest.personal-pages.config.ts).
        exclude: [...configDefaults.exclude, PERSONAL_PAGES, ...(process.env.MESH_SKIP_QUIET ? fs.readFileSync(path.join(__dirname, 'scripts/mesh-quiet-files.txt'), 'utf8').split(/\s+/).filter(Boolean) : [])],
      }),
    ],
  },
});
