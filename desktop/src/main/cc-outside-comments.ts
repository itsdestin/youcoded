// Claude Code's comment tools reaching a file outside the chat's project: in-project reads are allowed at
// once, an outside file raises the Yes / Allow for this chat / No card, and the chat-wide answer is recorded
// and stripped before Claude Code sees it. Grants are in memory only; desktop and Android share this module.
import { cleanNote } from '../shared/declined-result';
import * as path from 'path';
import { promises as fsp } from 'fs';
import type { EventEmitter } from 'events';
import { bareDocCommentsToolName } from '../shared/doc-comments-mcp';

/** `approved`: outside files the person said Yes to, one entry per Yes, each
 *  used up by the one Word/Excel request it allowed (claimOutsideApproval). */
interface CommentsSession { serverId: string; cwd: string; granted: boolean; approved: string[] }
const sessions = new Map<string, CommentsSession>();
/** Outside-file asks awaiting an answer. `chatWide`: the card offered "Allow
 *  for this chat" (a helper's plain card never does). `target`: the file asked about. */
const openAsks = new Map<string, { sessionId: string; chatWide: boolean; target: string }>();
/** The chat's current permission mode as the app last read it ('auto', 'bypass', ...). */
let modeOf: (sessionId: string) => string | null | undefined = () => undefined;

/** A bare hook deny reads to Claude as a mystery safety check, so say the person chose No. Claude Code passes
 *  a deny's `message` into the tool result (docs/cc-dependencies.md). */
const OUTSIDE_COMMENTS_DECLINED =
  "The user declined comments on this file, which is outside this chat's project. Ask what they would like instead; don't try to reach the file another way.";

/** Tracks each session's comment helper; unanswered asks are forgotten so the list cannot grow. */
export function trackOutsideComments(sessionManager: EventEmitter, hookRelay?: EventEmitter): void {
  hookRelay?.on('permission-expired', (_sessionId: string, requestId: string) => forgetCommentAsk(requestId));
  sessionManager.on('doc-comments-mcp-attached', (sessionId: string, cwd: string, _token: string, serverId: string) => {
    sessions.set(sessionId, { serverId, cwd, granted: false, approved: [] });
  });
  sessionManager.on('session-exit', (sessionId: string) => {
    sessions.delete(sessionId);
    for (const [requestId, open] of openAsks) if (open.sessionId === sessionId) openAsks.delete(requestId);
  });
}

export function setOutsideCommentsModeLookup(lookup: (sessionId: string) => string | null | undefined): void {
  modeOf = lookup;
}

/** Exported for Antigravity chats, whose asks end without passing through the hook relay (agy/app-tools.ts). */
export function forgetCommentAsk(requestId: string): void {
  openAsks.delete(requestId);
}

/** An outside Word/Excel request needs the person's own answer recorded here: "Allow for this chat", or a Yes
 *  for that file (used once). In "auto" and "skip permissions" modes nobody is asked, so it passes. */
export async function claimOutsideApproval(sessionId: string, realTarget: string): Promise<boolean> {
  const info = sessions.get(sessionId);
  if (!info) return false;
  if (info.granted) return true;
  const mode = modeOf(sessionId);
  if (mode === 'auto' || mode === 'bypass') return true;
  const want = sameFileKey(realTarget);
  for (let i = 0; i < info.approved.length; i++) {
    const real = await fsp.realpath(info.approved[i]).catch(() => path.resolve(info.approved[i]));
    if (sameFileKey(real) === want) {
      info.approved.splice(i, 1);
      return true;
    }
  }
  return false;
}

/** Windows and macOS file names ignore letter case by default; Linux's do not. */
function sameFileKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' || process.platform === 'darwin' ? resolved.toLowerCase() : resolved;
}

/** 'approve': answer allow now. 'ask': show a card and let no other
 *  auto-approve rule answer it. 'pass': not this module's call. */
export type CommentAskVerdict = 'approve' | 'ask' | 'pass';

/** Judge a Claude Code PermissionRequest. Stamps `external: true` on the
 *  payload when it raises the outside-file card. */
export function judgeCommentAsk(event: { sessionId: string; payload?: Record<string, unknown> }): CommentAskVerdict {
  const payload = event.payload;
  const info = sessions.get(event.sessionId);
  if (!payload || !info) return 'pass';
  const toolName = payload.tool_name;
  // Only THIS session's own server, by its per-deploy id.
  if (typeof toolName !== 'string' || !toolName.startsWith(`mcp__${info.serverId}__`)) return 'pass';
  const bare = bareDocCommentsToolName(toolName);
  if (bare === null) return 'pass';
  const target = (payload.tool_input as Record<string, unknown> | undefined)?.path;
  if (typeof target !== 'string') return 'pass';
  if (!isOutside(info.cwd, target)) return bare === 'ReadFileComments' ? 'approve' : 'pass';
  // A helper (Claude Code subagent) never holds or mints the chat-wide grant,
  // matching the app's own assistant: it gets the plain card every time.
  const requestId = payload._requestId;
  if (typeof payload.agent_id === 'string' && payload.agent_id) {
    if (typeof requestId === 'string') openAsks.set(requestId, { sessionId: event.sessionId, chatWide: false, target });
    return 'ask';
  }
  if (info.granted) return 'approve';
  if (typeof requestId === 'string') openAsks.set(requestId, { sessionId: event.sessionId, chatWide: true, target });
  payload.external = true;
  return 'ask';
}

/** The answer to a Claude Code ask, on its way to Claude Code: records "Allow
 *  for this chat" for an open outside-file ask, gives a "No" its reason, and
 *  always strips the field (Claude Code's hook answer has no such key). */
export function takeCommentAnswer(requestId: string, decision: object): object {
  const { allowOutsideCommentsForSession, ...rest } = decision as Record<string, unknown>;
  const open = openAsks.get(requestId);
  if (open === undefined) return rest;
  openAsks.delete(requestId);
  const inner = (rest.decision as Record<string, unknown> | undefined) ?? rest;
  // A typed note is a reason of its own (main/ipc/permissions.ts puts it in words).
  if (inner.behavior === 'deny' && inner.message === undefined && !cleanNote(inner.note)) {
    return rest.decision ? { ...rest, decision: { ...inner, message: OUTSIDE_COMMENTS_DECLINED } } : { ...rest, message: OUTSIDE_COMMENTS_DECLINED };
  }
  const info = sessions.get(open.sessionId);
  if (info && inner.behavior === 'allow') {
    if (open.chatWide && allowOutsideCommentsForSession === true) info.granted = true;
    else info.approved.push(open.target);
  }
  return rest;
}

/** Lexical, no disk reads: this runs on the main process for every ask. A relative path is never "outside";
 *  the helper's own containment check refuses escapes. */
function isOutside(cwd: string, target: string): boolean {
  if (!path.isAbsolute(target) || !cwd) return false;
  const rel = path.relative(path.resolve(cwd), path.resolve(target));
  return rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);
}

/** Tests only. */
export function resetOutsideCommentsForTests(): void {
  sessions.clear();
  openAsks.clear();
  modeOf = () => undefined;
}
