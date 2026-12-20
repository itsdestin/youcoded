import path from 'path';
import os from 'os';
import fs from 'fs';
import { mutateFileUnderLock } from './artifacts/cas-write';
import { atomicWrite } from './atomic-write';

// Answers Claude Code's own first-run "Choose the text style that looks best with your terminal" question
// BEFORE the person ever meets it.
//
// WHY (Destin, 2026-12-13): after Install on Start, a brand-new user's first Claude Code session opened on that
// terminal-colour question, which means nothing inside YouCoded (the app draws its own chat, not a terminal). He chose:
// the app answers it silently with a sensible choice so they go straight on (to sign-in).
//
// HOW (probed against Claude Code 2.1.346 in a throwaway HOME, 2026-12-13): `theme` alone does NOT skip the screen; it
// is skipped by `hasCompletedOnboarding: true` in ~/.claude.json, after which Claude Code goes straight to its folder-trust
// dialog (which the app already answers as a card). Side effect, accepted: the one-screen "Security notes" is skipped too,
// because Claude Code treats both as the same onboarding. Dependency recorded in docs/cc-dependencies.md.
//
// NEVER overwrite a choice: if either key is already in the file the person (or Claude Code) has been through, or
// deliberately configured, onboarding, so the file is left exactly as it is. A file that does not parse is also left
// alone (it is Claude Code's file; mcp-reconciler.ts has the same rule).
//
// Runs from the launch chores on desktop (main.ts) and on the phone (headless-boot.ts: the phone runs this same backend).

/** Dark, not read from the app's theme: the main process does not know it, and the app never shows Claude Code's own colours. */
const SEEDED_THEME = 'dark';

export type SeedResult = 'seeded' | 'already-set' | 'unreadable' | 'locked';

export async function seedClaudeFirstRun(): Promise<SeedResult> {
  // Resolved per call (not at module load) so a changed home, and tests that stub it, are honoured.
  const target = path.join(os.homedir(), '.claude.json');
  let result: SeedResult = 'already-set';
  const ok = await mutateFileUnderLock(target, async (onDisk) => {
    let cfg: Record<string, unknown> = {};
    if (onDisk !== null && onDisk.trim() !== '') {
      try {
        const parsed = JSON.parse(onDisk);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { result = 'unreadable'; return null; }
        cfg = parsed as Record<string, unknown>;
      } catch { result = 'unreadable'; return null; }
    }
    if ('theme' in cfg || 'hasCompletedOnboarding' in cfg) { result = 'already-set'; return null; }
    result = 'seeded';
    // WHY we write here and return null, not return the text (same as mcp-reconciler.ts mutateClaudeJson): the lock helper's own
    // write uses the default 0644, and this file holds decrypted MCP keys, so a private (0600) file became world-readable
    // after the first launch. The shared atomicWrite takes a mode. A stricter existing mode (e.g. 0400) is kept, never loosened.
    let mode = 0o600;
    if (process.platform !== 'win32') {
      try { mode = (await fs.promises.stat(target)).mode & 0o600 || 0o600; } catch { /* benign: no file yet, so the default private mode applies */ }
    }
    await atomicWrite(target, JSON.stringify({ ...cfg, theme: SEEDED_THEME, hasCompletedOnboarding: true }, null, 2), { mode });
    return null;
  });
  return ok ? result : 'locked';
}
