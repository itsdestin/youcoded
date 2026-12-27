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
// WHY three files (2026-12-19): two `--settings` flags do NOT combine (probed on 2.1.353: the last one alone is read), so a talk-only chat's own Fast mode must ride in THIS file. `fastMode` is a per-chat value, and one file
// serves every talk-only chat, so there is one file per value: none (the chat has no value of its own), on, off.
export const talkOnlySettingsPath = (userData: string, fast?: boolean): string => path.join(userData, fast === undefined ? 'talk-only-settings.json' : fast ? 'talk-only-settings-fast-on.json' : 'talk-only-settings-fast-off.json');

/** Write (or refresh) the file. Throws `talk-only-relay-missing` when the app's relay script is not installed, so the caller refuses the start. `home` is an input so a test never touches the real one. */
export async function prepareTalkOnlySettings(userData: string, home: string = os.homedir()): Promise<string> {
  const relay = path.join(home, '.claude', 'youcoded-hooks', 'relay.js');
  if (!(await fs.promises.stat(relay).then((s) => s.isFile(), () => false /* benign: no relay installed = refuse the start, below */))) throw new Error('talk-only-relay-missing');
  const command = `node ${JSON.stringify(relay)}`;
  const hooks = Object.fromEntries(TALK_ONLY_RELAY_EVENTS.map((e) => [e, [{ hooks: [{ type: 'command', command, timeout: 10 }] }]]));
  await fs.promises.mkdir(userData, { recursive: true });
  for (const fast of [undefined, true, false] as const) {
    const target = talkOnlySettingsPath(userData, fast);
    // temp file then rename: a start never reads a half-written file
    const tmp = `${target}.${process.pid}.tmp`;
    await fs.promises.writeFile(tmp, JSON.stringify(fast === undefined ? { hooks } : { hooks, fastMode: fast }, null, 2), 'utf8');
    await fs.promises.rename(tmp, target);
  }
  const file = talkOnlySettingsPath(userData);
  return file;
}
