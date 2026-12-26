// The photo-only `shoot` build must be the ONLY build carrying the screen driver, screen marks and (with the
// landing page) the workbench's fake backend: in the public demo the openers would let a page script open any
// screen. Folding needs `__SHOOT__` literal at each use site (vite.config.ts `define`). The photo-only build
// must CONTAIN every marker, or the absence checks pass vacuously.
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const run = promisify(execFile);
const DESKTOP = resolve(__dirname, '..');
const VITE = join(DESKTOP, 'node_modules', 'vite', 'bin', 'vite.js');

/** Every asset's text, concatenated. */
const bundleText = (dir: string) =>
  readdirSync(join(dir, 'assets'))
    .filter((f) => /\.(js|css)$/.test(f))
    .map((f) => readFileSync(join(dir, 'assets', f), 'utf8'))
    .join('\n');

async function build(out: string, env: Record<string, string>) {
  await run(process.execPath, [VITE, 'build', '--outDir', out, '--emptyOutDir', '--logLevel', 'error'], {
    cwd: DESKTOP,
    // Only the flags under test: a leaked VITE_* must not decide the result, and vitest's NODE_ENV=test would
    // build with DEV true.
    env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('VITE_') && k !== 'NODE_ENV')), ...env },
    maxBuffer: 64 * 1024 * 1024,
  });
  return bundleText(out);
}

it('the landing demo build stays inside its own checkout', () => {
  // WHY: Vite resolves --outDir from its configured root, not the shell cwd.
  // Resolving from DESKTOP let the old command pass while leaving the served embed stale.
  const pkg = JSON.parse(readFileSync(join(DESKTOP, 'package.json'), 'utf8'));
  const config = readFileSync(join(DESKTOP, 'vite.config.ts'), 'utf8');
  const root = config.match(/root:\s*['"]([^'"]+)['"]/)?.[1];
  const output = String(pkg.scripts['build:site']).match(/--outDir\s+(\S+)/)?.[1];
  expect(root, 'the Vite config declares its root').toBeTruthy();
  expect(output, 'the site build declares its output directory').toBeTruthy();
  expect(resolve(DESKTOP, root!, output!)).toBe(resolve(DESKTOP, '..', 'docs', 'site'));
});

// The screen driver, the mark attribute as JSX emits it, and the fake backend's installer.
const DRIVER = '__youcodedScreens';
const MARK = '"data-screen":';
const MOCK = 'installMock';

// The developer practice pages (`?view=`) are for the workbench and photo-only build only; each marker is a
// string only that page's code carries.
const DEV_PAGE_MARKERS = ['buddy-session', 'data-template-scene', '--template-scene'];

describe('photo-only build stays out of the app and the landing page', () => {
  let root = '';
  const text: Record<'app' | 'site' | 'shoot', string> = { app: '', site: '', shoot: '' };

  beforeAll(async () => {
    root = mkdtempSync(join(tmpdir(), 'shoot-guard-'));
    // One build at a time: each holds ~2 GB, beside the other test workers.
    text.app = await build(join(root, 'app'), {});
    text.site = await build(join(root, 'site'), { VITE_WORKBENCH: '1' });
    text.shoot = await build(join(root, 'shoot'), { VITE_WORKBENCH: '1', VITE_SHOOT: '1' });
  }, 180_000);
  afterAll(() => { if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });

  it('the photo-only build carries the driver, the marks and the fake backend', () => {
    expect(text.shoot.includes(DRIVER), `shoot build should contain ${DRIVER}`).toBe(true);
    expect(text.shoot.includes(MARK), `shoot build should contain ${MARK}`).toBe(true);
    expect(text.shoot.includes(MOCK), `shoot build should contain ${MOCK}`).toBe(true);
  });

  it('the real app carries none of them', () => {
    expect(text.app.includes(DRIVER), `app build must not contain ${DRIVER}`).toBe(false);
    expect(text.app.includes(MARK), `app build must not contain ${MARK}`).toBe(false);
    expect(text.app.includes(MOCK), `app build must not contain ${MOCK}`).toBe(false);
  });

  it('the landing page demo carries the fake backend but no driver or marks', () => {
    expect(text.site.includes(MOCK), `site build should contain ${MOCK}`).toBe(true);
    expect(text.site.includes(DRIVER), `site build must not contain ${DRIVER}`).toBe(false);
    expect(text.site.includes(MARK), `site build must not contain ${MARK}`).toBe(false);
  });

  it('the photo-only build carries the developer practice pages (so the absence checks below are not vacuous)', () => {
    for (const m of DEV_PAGE_MARKERS) expect(text.shoot.includes(m), `shoot build should contain "${m}"`).toBe(true);
  });

  it('neither the real app nor the landing page demo carries any developer practice page', () => {
    for (const m of DEV_PAGE_MARKERS) {
      expect(text.app.includes(m), `app build must not contain "${m}"`).toBe(false);
      expect(text.site.includes(m), `site build must not contain "${m}"`).toBe(false);
    }
  });
});
