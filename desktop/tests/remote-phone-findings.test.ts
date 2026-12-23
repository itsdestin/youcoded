import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hasFeatureName } from '../src/renderer/remote-unsupported';
import { REMOTE_SCREEN_CAPABILITIES } from '../src/shared/capabilities';

import { readStripped } from './helpers/guard-scope';
import { IPC } from '../src/shared/backend-contract';

// For the theme-read guard cases below: the appearance channels import electron, and a test can
// point the theme manifest lookup at a file outside the themes folder.
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }));
const manifestOverride: { path: string | null } = { path: null };
vi.mock('../src/main/theme-watcher', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/main/theme-watcher')>();
  return { ...actual, userThemeManifest: (slug: string) => manifestOverride.path ?? actual.userThemeManifest(slug) };
});

// Comments stripped, or a note quoting code satisfies an assertion about it. fileURLToPath, not
// `.pathname`, which is `/D:/a/…` on Windows.
const read = (rel: string) => readStripped(fileURLToPath(new URL(rel, import.meta.url)));
const server = read('../src/main/remote-server.ts');
const shim = read('../src/renderer/remote-shim.ts');
const themeCtx = read('../src/renderer/state/theme-context.tsx');
// The sign-in screen lives in remote-gate.tsx.
const index = read('../src/renderer/remote-gate.tsx');

// What a phone connected to a computer must get right.
describe('a phone is never shown a channel id', () => {
  it('says nothing at all rather than reading an unnamed channel out loud', () => {
    // A toast must never name an internal channel to someone who does not write code.
    expect(hasFeatureName('definitely:not-a-real-namespace')).toBe(false);
    expect(shim).toContain('if (!hasFeatureName(channel)) {');
    // ...and the developer still finds out, in the console rather than on his screen.
    expect(shim).toMatch(/console\.warn\(`\[remote-shim\] not available over remote access \(unnamed\)/);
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
    // A plain phone browser connects through connect(), not connectToHost (that is the Android pairing), so
    // connect() must set remote mode or everything keyed on it is inert.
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
    expect(index).toMatch(/no password set/i);
    // An older host has no such endpoint; the screen must keep working as it did.
    expect(index).toMatch(/\.catch\(\(\) => \{\}\)/);
  });
});

describe('a load that failed is not a list that is empty', () => {
  const resume = read('../src/renderer/components/ResumeBrowser.tsx');

  it('never reports someone\u2019s own history as absent because a request failed', () => {
    // A failed session list must not say "No previous sessions found".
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
    // appearance:get names the theme but a phone also needs theme:read-file (a channel-table entry, one
    // handler for both doors, with the slug guard), or community themes fall back to built-in.
    const entries = read('../src/main/ipc/appearance.ts');
    expect(entries).toContain('name: IPC.THEME_READ_FILE');
    // Reading only. Writing a theme stays the computer's like every other host change: the table refuses it for a phone.
    expect(entries).toMatch(/name: IPC\.THEME_WRITE_FILE, kind: 'handle', remoteAllowed: false/);
    expect(server).not.toContain("case 'theme:write-file'");
  });

  it('paired to a computer that serves no theme pictures, takes the colours and leaves the wallpaper behind', () => {
    // Dropping `background` also zeroes the glass knobs.
    expect(themeCtx).toMatch(/!getCapabilities\(\)\.themePictures \? \{ \.\.\.activeTheme, background: undefined \}/);
    expect(REMOTE_SCREEN_CAPABILITIES.themePictures).toBe(false);
  });
});
