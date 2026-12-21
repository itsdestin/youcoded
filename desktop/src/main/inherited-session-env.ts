// The one rule for which of the app's own environment variables a chat's program must NOT receive. Everything else goes through, so
// the program sees the person's real setup (SSH agent, Android SDK, proxies...). Used for Claude Code (session-manager.ts and the
// sign-in in prerequisite-installer.ts, at the point where they start pty-worker.js) and for Antigravity (agy/acp-client.ts).
//
// WHY these names: when YouCoded is itself started from inside a Claude Code session (`bash scripts/run-dev.sh` run from the Bash
// tool, or any terminal that is a CC session), it inherits CLAUDECODE=1, CLAUDE_CODE_CHILD_SESSION=1, CLAUDE_CODE_SESSION_ID=<parent>
// and so on. Passing those down makes the spawned `claude` believe it is a NESTED session, and nested interactive CC writes no
// top-level transcript to ~/.claude/projects/<slug>/<id>.jsonl. The TranscriptWatcher then has nothing to read, so chat view stays
// permanently empty although the terminal shows output normally and hooks still fire. See docs/pty-io.md → Launch environment.
/** The names themselves (pty-worker.js keeps a copy; a test keeps the two the same). */
export const INHERITED_SESSION_NAMES = [
  'CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_EFFORT',
] as const;
const SESSION_IDENTITY = new Set<string>(INHERITED_SESSION_NAMES);
// WHY: an app started from another Claude session must never hand on that session's control capability (URL and token).
// pty-worker.js adds this session's own pair afterwards.
const CONTROL_PREFIX = 'YOUCODED_CC_CONTROL_';

/** True for a variable that belongs to ANOTHER session. Case is ignored because Windows ignores it. */
export function isInheritedSessionVar(name: string): boolean {
  const upper = name.toUpperCase();
  return SESSION_IDENTITY.has(upper) || upper.startsWith(CONTROL_PREFIX);
}

/** A copy of `env` without those variables. */
export function withoutInheritedSession(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !isInheritedSessionVar(name)));
}
