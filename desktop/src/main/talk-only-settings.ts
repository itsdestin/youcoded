// talk-only-settings.ts — the settings FILE that gives a talk-only Claude Code chat the app's own hook relay and nothing else.
//
// WHY it exists: a talk-only start passes `--restricted` (the person's own hooks, plugins and custom commands must not run on this device), and `--restricted` also drops the app's own
// relay, which lives in the user settings file. Hooks passed with `--settings <file>` DO run under `--restricted` (probed, docs/cc-dependencies.md), so the relay comes back through this file.
// WHY a file and not inline JSON: quotes in an argument are unsafe on a Windows `.cmd` shim.
// WHY all the file work is here, async, and done BEFORE the session is created (reviewer round 5): createSession is synchronous and must not touch the disk; a missing relay must refuse the start where
// the person sees it, not leave the chat on "Initializing".
import fs from 'fs';
import os from 'os';
import path from 'path';

/** The events the app's relay listens to (same list as scripts/install-hooks.js FIRE_AND_FORGET_EVENTS; a test pins that they match). PermissionRequest is left out: a chat with no tools never asks. */
export const TALK_ONLY_RELAY_EVENTS = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'Stop', 'UserPromptSubmit', 'SessionStart', 'SessionEnd', 'Notification', 'SubagentStart', 'SubagentStop'] as const;

/** Where the file lives (pure: no disk). */
export const talkOnlySettingsPath = (userData: string): string => path.join(userData, 'talk-only-settings.json');

/** Write (or refresh) the file. Throws `talk-only-relay-missing` when the app's relay script is not installed, so the caller refuses the start. `home` is an input so a test never touches the real one. */
export async function prepareTalkOnlySettings(userData: string, home: string = os.homedir()): Promise<string> {
  const relay = path.join(home, '.claude', 'youcoded-hooks', 'relay.js');
  if (!(await fs.promises.stat(relay).then((s) => s.isFile(), () => false /* benign: no relay installed = refuse the start, below */))) throw new Error('talk-only-relay-missing');
  const command = `node ${JSON.stringify(relay)}`;
  const body = { hooks: Object.fromEntries(TALK_ONLY_RELAY_EVENTS.map((e) => [e, [{ hooks: [{ type: 'command', command, timeout: 10 }] }]])) };
  const file = talkOnlySettingsPath(userData);
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  // temp file then rename: a start never reads a half-written file
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.promises.writeFile(tmp, JSON.stringify(body, null, 2), 'utf8');
  await fs.promises.rename(tmp, file);
  return file;
}

/** The one folder every talk-only chat runs in (pure: no disk). The ONLY folder this file ever marks as trusted. */
export const talkOnlySharedDir = (userData: string): string => path.join(userData, 'talk-only', 'shared');

/**
 * Pre-answer Claude Code's "Trust this folder?" for the app's own talk-only folder, exactly as Claude Code records a "yes": `projects[<folder>].hasTrustDialogAccepted = true` in its `.claude.json`.
 * WHY (two-computer run 5): the person never chose this folder and the assistant has no tools in it, so the question is false and cannot be answered sensibly.
 * WHY only `talkOnlySharedDir(userData)`: a folder the person picked must keep asking. `dir` that is anything else is refused here, whatever the caller passes.
 * `home` is an input so a test never touches the real one. Never throws and never replaces a file it cannot read as JSON (worst case: the person sees Claude Code's own question, as before). Returns whether the folder is marked.
 */
export async function trustTalkOnlyFolder(userData: string, dir: string, home: string = os.homedir()): Promise<boolean> {
  if (path.resolve(dir) !== path.resolve(talkOnlySharedDir(userData))) return false;
  const file = path.join(home, '.claude.json');
  try {
    let cfg: Record<string, unknown> = {};
    try { cfg = JSON.parse(await fs.promises.readFile(file, 'utf8')) as Record<string, unknown>; }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return false; /* an unreadable file is never overwritten */ }
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return false;
    const projects = (cfg.projects && typeof cfg.projects === 'object' ? cfg.projects : {}) as Record<string, Record<string, unknown>>;
    if (projects[dir]?.hasTrustDialogAccepted === true) return true;
    projects[dir] = { ...(projects[dir] ?? {}), hasTrustDialogAccepted: true };
    const tmp = `${file}.${process.pid}.talk-only.tmp`;
    await fs.promises.writeFile(tmp, JSON.stringify({ ...cfg, projects }, null, 2), { encoding: 'utf8', mode: 0o600 });
    await fs.promises.rename(tmp, file);
    return true;
  } catch { /* benign: the folder just stays unmarked and Claude Code asks its own question, as it always did */ return false; }
}
