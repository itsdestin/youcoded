// `refuseUnknownProjectRoot` is the ONE place that checks a docComments:* `projectRoot` is a root the app
// knows (the store's containment check only proves `path` is inside whatever root it is given). Desktop and
// remote reuse it, so it is tested directly.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

// WHY its own home folder: the folder picker saves "Home" into the shared home as a known folder, which would
// make "$HOME is refused" depend on test order.
let refuseUnknownProjectRoot: typeof import('../src/main/doc-comments/doc-comments-gate').refuseUnknownProjectRoot;
let ownHome = '';
const sharedHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
beforeAll(async () => {
  ownHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ycd-doc-comments-gate-home-'));
  process.env.HOME = ownHome; process.env.USERPROFILE = ownHome;
  vi.resetModules();   // the folder and project lists work out their paths when first loaded
  ({ refuseUnknownProjectRoot } = await import('../src/main/doc-comments/doc-comments-gate'));
});
afterAll(() => {
  process.env.HOME = sharedHome.HOME; process.env.USERPROFILE = sharedHome.USERPROFILE;
  fs.rmSync(ownHome, { recursive: true, force: true });
});

describe('refuseUnknownProjectRoot', () => {
  it('proceeds (returns null) when projectRoot is not supplied at all', async () => {
    await expect(refuseUnknownProjectRoot(undefined)).resolves.toBeNull();
  });

  it('refuses "/" — the exact forged root the finding names: containment against an unvetted root is a no-op', async () => {
    await expect(refuseUnknownProjectRoot('/')).resolves.toEqual({ ok: false, error: 'unknown-project-root' });
  });

  it('refuses $HOME the same way', async () => {
    await expect(refuseUnknownProjectRoot(os.homedir())).resolves.toEqual({ ok: false, error: 'unknown-project-root' });
  });

  it('refuses an ordinary temp directory that was never registered as a saved folder, an indexed project, or a live session root', async () => {
    const forged = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-doc-comments-gate-forged-'));
    try {
      await expect(refuseUnknownProjectRoot(forged)).resolves.toEqual({ ok: false, error: 'unknown-project-root' });
    } finally {
      await fs.promises.rm(forged, { recursive: true, force: true });
    }
  });

  it('accepts a root that is one of the caller-supplied live session roots, even when it is not a saved folder or indexed project', async () => {
    const sessionCwd = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-doc-comments-gate-session-'));
    try {
      await expect(refuseUnknownProjectRoot(sessionCwd, [sessionCwd])).resolves.toBeNull();
    } finally {
      await fs.promises.rm(sessionCwd, { recursive: true, force: true });
    }
  });

  it('still refuses when extraSessionRoots is non-empty but does not contain the named root', async () => {
    const forged = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-doc-comments-gate-forged2-'));
    const unrelatedSession = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-doc-comments-gate-unrelated-'));
    try {
      await expect(refuseUnknownProjectRoot(forged, [unrelatedSession])).resolves.toEqual({ ok: false, error: 'unknown-project-root' });
    } finally {
      await fs.promises.rm(forged, { recursive: true, force: true });
      await fs.promises.rm(unrelatedSession, { recursive: true, force: true });
    }
  });
});
