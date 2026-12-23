// The app's environment variables a chat's program must NOT receive; all else passes through.
// Started from inside Claude Code, the app inherits CLAUDECODE etc.; a child `claude` would think it is nested,
// write no transcript, and chat view would stay empty. See docs/pty-io.md → Launch environment.
/** The names themselves (pty-worker.js keeps a copy; a test keeps the two the same). */
export const INHERITED_SESSION_NAMES = [
  'CLAUDECODE', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_SESSION_ID', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_EXECPATH', 'CLAUDE_EFFORT',
] as const;
const SESSION_IDENTITY = new Set<string>(INHERITED_SESSION_NAMES);
// Never hand on another session's control URL and token; pty-worker.js adds this session's own.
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
