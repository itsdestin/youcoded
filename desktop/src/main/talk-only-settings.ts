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

// WHY `--restricted` also signs a person out: it drops their settings file, where an API key, key helper, token or gateway address may live. Only
// these pass through. Secrets go to the program's environment (never a second copy on disk, never a log); the helper commands go in the file.
const SIGN_IN_ENV = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_API_KEY_HELPER_TTL_MS',
  'CLAUDE_CODE_USE_BEDROCK', 'ANTHROPIC_BEDROCK_BASE_URL', 'AWS_BEARER_TOKEN_BEDROCK', 'AWS_REGION', 'AWS_PROFILE', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN',
  'CLAUDE_CODE_USE_VERTEX', 'ANTHROPIC_VERTEX_BASE_URL', 'ANTHROPIC_VERTEX_PROJECT_ID', 'CLOUD_ML_REGION', 'GOOGLE_APPLICATION_CREDENTIALS',
  'CLAUDE_CODE_USE_FOUNDRY', 'ANTHROPIC_FOUNDRY_API_KEY', 'ANTHROPIC_FOUNDRY_RESOURCE', 'ANTHROPIC_FOUNDRY_BASE_URL',
];
const SIGN_IN_COMMANDS = ['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport'];

let signInEnv: Record<string, string> = {};
/** The sign-in variables the last prepare read; the session start (synchronous) takes them from here. */
export const talkOnlySignInEnv = (): Record<string, string> => signInEnv;

async function readSignIn(home: string): Promise<Record<string, string>> {
  const settings: any = await fs.promises.readFile(path.join(home, '.claude', 'settings.json'), 'utf8').then(JSON.parse)
    .catch(() => ({})); // benign: no readable settings file = nothing to pass; the error text could quote the file, so it is not logged
  const env = settings?.env ?? {};
  signInEnv = Object.fromEntries(SIGN_IN_ENV.filter((k) => typeof env[k] === 'string').map((k) => [k, env[k] as string]));
  return Object.fromEntries(SIGN_IN_COMMANDS.filter((k) => typeof settings?.[k] === 'string').map((k) => [k, settings[k] as string]));
}

/** Write (or refresh) the file. Throws `talk-only-relay-missing` when the app's relay script is not installed, so the caller refuses the start. `home` is an input so a test never touches the real one. */
export async function prepareTalkOnlySettings(userData: string, home: string = os.homedir()): Promise<string> {
  const relay = path.join(home, '.claude', 'youcoded-hooks', 'relay.js');
  if (!(await fs.promises.stat(relay).then((s) => s.isFile(), () => false /* benign: no relay installed = refuse the start, below */))) throw new Error('talk-only-relay-missing');
  const signIn = await readSignIn(home);
  const command = `node ${JSON.stringify(relay)}`;
  const hooks = Object.fromEntries(TALK_ONLY_RELAY_EVENTS.map((e) => [e, [{ hooks: [{ type: 'command', command, timeout: 10 }] }]]));
  await fs.promises.mkdir(userData, { recursive: true });
  for (const fast of [undefined, true, false] as const) {
    const target = talkOnlySettingsPath(userData, fast);
    // temp file then rename: a start never reads a half-written file
    const tmp = `${target}.${process.pid}.tmp`;
    await fs.promises.writeFile(tmp, JSON.stringify(fast === undefined ? { ...signIn, hooks } : { ...signIn, hooks, fastMode: fast }, null, 2), { encoding: 'utf8', mode: 0o600 });
    await fs.promises.rename(tmp, target);
  }
  const file = talkOnlySettingsPath(userData);
  return file;
}
