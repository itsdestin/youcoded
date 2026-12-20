import { describe, expect, it, vi } from 'vitest';
import fs, { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasFeatureName, remoteFeatureName, remoteUnsupportedMessage } from '../src/renderer/remote-unsupported';
import { REMOTE_SCREEN_CAPABILITIES } from '../src/shared/capabilities';

import { readStripped, assertPatternMatches } from './helpers/guard-scope';
import { IPC } from '../src/shared/backend-contract';

// For the theme-read guard cases below: the appearance channels import electron, and a test can
// point the theme manifest lookup at a file outside the themes folder.
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }));
const manifestOverride: { path: string | null } = { path: null };
vi.mock('../src/main/theme-watcher', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/theme-watcher')>();
  return { ...actual, userThemeManifest: (slug: string) => manifestOverride.path ?? actual.userThemeManifest(slug) };
});

// Comments stripped: a WHY note that QUOTES the old code will otherwise satisfy an
// assertion about the new code. See .claude/rules/test-suite-hygiene.md.
// fileURLToPath, not `.pathname`: on Windows that is `/D:/a/…` and the read fails
// with ENOENT (the red Windows CI leg, dev-workspace.md; fixed 2026-09-16).
const read = (rel: string) => readStripped(fileURLToPath(new URL(rel, import.meta.url)));
const server = read('../src/main/remote-server.ts');
const shim = read('../src/renderer/remote-shim.ts');
const classifier = read('../src/renderer/hooks/useAttentionClassifier.ts');
const themeCtx = read('../src/renderer/state/theme-context.tsx');
// The sign-in screen moved out of index.tsx into remote-gate.tsx (2026-09-11) so it could be tested.
const index = read('../src/renderer/remote-gate.tsx');

/**
 * Three things Destin hit the first time a phone actually connected to a computer through
 * this app (2026-09-10). Everything before that point was tests and screenshots.
 */
describe('a phone is never shown a channel id', () => {
  it('says nothing at all rather than reading an unnamed channel out loud', () => {
    // What he saw: "terminal:get-screen-text isn't available via remote access yet."
    // flashed and vanished. It named an internal channel, to someone who does not write
    // code, about a poll he never asked for.
    expect(hasFeatureName('definitely:not-a-real-namespace')).toBe(false);
    expect(shim).toContain('if (!hasFeatureName(channel)) {');
    // ...and the developer still finds out, in the console rather than on his screen.
    expect(shim).toMatch(/console\.warn\(`\[remote-shim\] not available over remote access \(unnamed\)/);
  });

  it('names the terminal, for anything that still reaches this path', () => {
    expect(hasFeatureName('terminal:get-screen-text')).toBe(true);
    const message = remoteUnsupportedMessage('terminal:get-screen-text');
    expect(message).toContain(remoteFeatureName('terminal:get-screen-text')); // the feature's name, not the raw channel
    expect(message).not.toContain('terminal:get-screen-text');
  });

  it('does not poll the host for terminal text from a browser at all', () => {
    // The root cause, and a documented invariant: `.claude/rules/react-renderer.md` says a
    // remote browser takes attention from status:data's attentionMap and must not run its
    // own classifier. It was running, once a second, for the life of every connection.
    // R4-1: the gate is the screen's `terminalScreenRead` capability, which the host reports false to every remote screen.
    expect(classifier).toContain("import { getCapabilities } from '../platform';");
    // assertPatternMatches proves the regex can match SOMETHING before it is trusted to
    // prove the source does — a pattern matching nothing passes a `not`, and reads green.
    // R5-4b: and not `sessionRecord`: wherever the computer keeps a record its main process owns the "may be stuck" reading.
    const shape = /const hasBuffer = \(provider === undefined \|\| provider === 'claude'\) && getCapabilities\(\)\.terminalScreenRead && !getCapabilities\(\)\.sessionRecord;/;
    assertPatternMatches(shape, "const hasBuffer = (provider === undefined || provider === 'claude') && getCapabilities().terminalScreenRead && !getCapabilities().sessionRecord;", 'classifier remote gate');
    expect(REMOTE_SCREEN_CAPABILITIES.terminalScreenRead).toBe(false);
    expect(classifier).toMatch(shape);
  });
});

describe('connecting a phone does not open with a list of what is broken', () => {
  it('the app\u2019s own boot fetches are recorded, not announced', () => {
    // Ten of these fired the moment a phone connected: skills, commands, themes, the
    // marketplace, project files, presence — every one a fetch the app makes on mount,
    // none of them asked for, none actionable. The person had not looked at anything yet.
    expect(shim).toContain('const BOOT_QUIET_MS = 4000;');
    expect(shim).toContain('if (connectedAt === 0 || Date.now() - connectedAt < BOOT_QUIET_MS) return;');
    // Measured from a real connection, not from page load: a slow first hop would
    // otherwise spend the quiet window waiting to connect.
    expect(shim).toMatch(/setConnectionState\('connected'\);\s*\n\s*markConnectedForNotices\(\);/);
  });

  it('several at once become one sentence, not a flicker of half-read ones', () => {
    const notice = read('../src/renderer/components/RemoteUnsupportedNotice.tsx');
    // Now gathered for a moment and said once through announce() (deck R-remote); behaviour is tested in RemoteUnsupportedNotice.test.tsx.
    expect(notice).toContain('GATHER_MS');
    expect(notice).toContain('if (!batch.includes(detail.feature)) batch.push(detail.feature);');
  });
});

describe('a phone browser knows it is remote', () => {
  it('declares remote mode on auth, not only on the Android pairing path', () => {
    // The flag that names this whole situation was set in exactly one place: connectToHost,
    // which is how an ANDROID app pairs to a desktop. A plain phone browser opening the
    // host's address goes through connect(), so isRemoteMode() was false there — on the one
    // surface the flag exists for. Everything keyed on it was inert: the terminal poll, the
    // wallpaper, the disabled Unpair button.
    expect(shim).toContain("if (!isAndroidLocal()) setConnectionMode('remote');");
    expect(shim).toMatch(/markConnectedForNotices\(\);[\s\S]{0,2000}setConnectionMode\('remote'\)/);
  });

  it('leaves an Android WebView on its own device local', () => {
    // file:// with no target is a WebView talking to a runtime on the same phone. It has a
    // real terminal buffer and real theme files, so it is not remote and must not be told
    // it is. The platform string cannot make this call: the host labels everyone 'desktop'.
    expect(shim).toContain("return isAndroidAppPage() && !targetUrl;");
  });
});

describe('a computer with no password says so before asking for one', () => {
  it('the host answers what it needs, without authentication and without saying more', () => {
    expect(server).toContain("=== '/remote-state'");
    expect(server).toContain('needsSetup: !this.config.passwordHash');
  });

  it('the sign-in screen asks first, and offers no box when there is nothing to type', () => {
    expect(index).toContain("fetch('/remote-state'");
    expect(index).toContain('if (needsSetup) {');
    expect(index).toMatch(/no remote access password/i);
    // An older host has no such endpoint; the screen must keep working as it did.
    expect(index).toMatch(/\.catch\(\(\) => \{\}\)/);
  });
});

describe('a load that failed is not a list that is empty', () => {
  const resume = read('../src/renderer/components/ResumeBrowser.tsx');

  it('never reports someone\u2019s own history as absent because a request failed', () => {
    // "oh wait it worked the second try for resume. idk why nothing appeared the first
    // time." — Destin, 2026-09-10, over remote access. The first attempt failed and the
    // screen said "No previous sessions found", which is a confident claim about his own
    // history. He had 946 conversations at that moment; the host function was fine.
    expect(resume).not.toContain('.catch(() => setSessions([]))');
    expect(resume).toContain('setLoadError(err?.message ? String(err.message) : \'\');');
    // A failure is a failure on screen, and it offers the one thing that fixes a
    // transient one: asking again.
    expect(resume).toMatch(/loadError !== null \?/);
    expect(resume).toMatch(/ErrorState[\s\S]{0,200}onRetry=\{loadSessions\}/);
  });

  it('says the reason when there is one and does not invent one when there is not', () => {
    expect(resume).toMatch(/Couldn.{1,8}t load your conversations: \$\{loadError\}/);
    expect(resume).toMatch(/message="Couldn.{1,8}t load your conversations\."/);
  });
});

describe('a phone paired to this computer looks like this computer', () => {
  const readTheme = async (slug: unknown) => {
    const { appearanceChannels } = await import('../src/main/ipc/appearance');
    return (appearanceChannels.find((c) => c.name === IPC.THEME_READ_FILE) as any).handler({ slug }, {});
  };

  // WHY: a phone that could ask for "../../something" would read private files off the computer
  // (keys, saved logins) just by naming a theme. The request must be refused, not answered.
  it('refuses a theme name that climbs out of the themes folder', async () => {
    // A real file that the climbing name genuinely points at, so a missing guard would read it.
    const { THEMES_DIR } = await import('../src/main/theme-watcher');
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ycd-climb-'));
    fs.mkdirSync(path.join(outside, 'x'));
    fs.writeFileSync(path.join(outside, 'x', 'manifest.json'), 'PRIVATE-CONTENTS');
    const climb = path.relative(THEMES_DIR, path.join(outside, 'x')).split(path.sep).join('/');
    try {
      expect(climb.startsWith('..')).toBe(true);
      await expect(readTheme(climb)).rejects.toThrow();
      await expect(readTheme('..')).rejects.toThrow();
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  // WHY: second line of defence. Even a well-formed name must never hand back a file that
  // resolves outside the themes folder (a link or odd folder layout); the secret must not leak.
  it('refuses a well-formed name whose file lives outside the themes folder', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ycd-outside-'));
    const secret = path.join(outside, 'manifest.json');
    fs.writeFileSync(secret, 'PRIVATE-CONTENTS');
    manifestOverride.path = secret;
    try {
      await expect(readTheme('looks-fine')).rejects.toThrow();
    } finally {
      manifestOverride.path = null;
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });

  it('the host will hand over a theme definition, read-only and path-guarded', () => {
    // The phone already learned WHICH theme (appearance:get was bridged); it could not
    // find out what the name meant, so a community theme fell back to a built-in.
    // WHY appearance.ts (2026-10-01 one-core R3-8): theme:read-file and theme:write-file are channel-table entries now; the same two guards
    // sit in the one handler both doors run, and the phone's soft answers are the entry's remoteOnError.
    const entries = read('../src/main/ipc/appearance.ts');
    expect(entries).toContain('name: IPC.THEME_READ_FILE');
    // Reading only. Writing a theme stays the computer's like every other host change: the table refuses it for a phone.
    expect(entries).toMatch(/name: IPC\.THEME_WRITE_FILE, kind: 'handle', remoteAllowed: false/);
    expect(server).not.toContain("case 'theme:write-file'");
  });

  it('takes the colours and leaves the wallpaper behind', () => {
    // A theme's background files live on the computer that owns them, so their paths mean
    // nothing in a phone browser. Dropping `background` also zeroes the glass knobs.
    // R4-1: asked as the `themePictures` capability, which the host reports false to every remote screen.
    expect(themeCtx).toMatch(/!getCapabilities\(\)\.themePictures \? \{ \.\.\.activeTheme, background: undefined \}/);
    expect(REMOTE_SCREEN_CAPABILITIES.themePictures).toBe(false);
  });
});
