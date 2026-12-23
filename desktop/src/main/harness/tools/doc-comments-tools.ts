// The assistant's six comment tools, calling the same store and dispatch modules as the app's windows.
import { z } from 'zod';
import { realpathSync } from 'fs';
import { isAbsolute } from 'path';
import { defineTool } from './registry';
import type { ToolContext, ToolResultPayload } from './types';
import {
  listComments,
  addComment,
  replyToComment,
  resolveComment,
  reopenComment,
  moveComment,
} from '../../doc-comments/doc-comments-store';
import {
  nativeFormatFor,
  listNativeComments,
  nativeComments,
  OUTSIDE_FILE_APPROVED,
  type OutsideApproval,
} from '../../doc-comments/doc-comments-dispatch';
import { refuseUnknownProjectRoot } from '../../doc-comments/doc-comments-gate';
import { checkPathGuard } from './guards';
import { bareDocCommentsToolName } from '../../../shared/doc-comments-mcp';
import type { CommentSelector, PersistedComment } from '../../../shared/doc-comments-types';
// Shared with the Claude Code script, so both show the model identical tool text.
import {
  READ_FILE_COMMENTS_DESCRIPTION,
  REPLY_TO_COMMENT_DESCRIPTION,
  RESOLVE_COMMENT_DESCRIPTION,
  REOPEN_COMMENT_DESCRIPTION,
  ADD_COMMENT_DESCRIPTION,
  MOVE_COMMENT_DESCRIPTION,
} from '../../../shared/doc-comments-tool-text';

const TEXT_QUOTE_SELECTOR = z.object({
  type: z.literal('TextQuoteSelector'),
  exact: z.string().describe('The exact text being commented on.'),
  prefix: z.string().describe('~32 chars of context immediately before the quote (whitespace-collapsed).'),
  suffix: z.string().describe('~32 chars of context immediately after the quote (whitespace-collapsed).'),
  occurrence: z.number().int().nonnegative().describe('0-indexed: which match of "exact" in the document this is.'),
}).strict();

const CELL_SELECTOR = z.object({
  type: z.literal('CellSelector'),
  cell: z.string().describe('Spreadsheet cell reference, e.g. "C4".'),
  sheet: z.string().optional().describe('Sheet tab name; omit if the workbook has only one sheet.'),
}).strict();

const COMMENT_SELECTOR = z.union([
  z.object({ kind: z.literal('text'), selector: TEXT_QUOTE_SELECTOR }).strict(),
  z.object({ kind: z.literal('cell'), selector: CELL_SELECTOR }).strict(),
]).describe('Where the comment attaches: a text quote (with surrounding context) for prose files, or a cell for spreadsheets.');

const PATH_FIELD = z.string().describe('Absolute or workspace-relative path of the commented file.');
const COMMENT_ID_FIELD = z.string().describe('The comment id — from a prior ReadFileComments call, or a reference the user handed you.');

/** ReadFileComments answers each comment's id as "id", and models pass it back under that name. */
function acceptId(input: unknown): unknown {
  if (!input || typeof input !== 'object') return input;
  const { id, ...rest } = input as Record<string, unknown>;
  return rest.commentId === undefined && typeof id === 'string' ? { ...rest, commentId: id } : input;
}

// The chat's own folder counts as known, registered or not; the store still refuses paths leaving it.
async function gateProjectRoot(ctx: ToolContext): Promise<string | null> {
  const gated = await refuseUnknownProjectRoot(ctx.cwd, [ctx.cwd]);
  return gated ? gated.error : null;
}

function describeError(result: { ok: false; error?: unknown }): string {
  return typeof result.error === 'string' ? result.error : 'unknown error';
}

/** The format is decided on the real target (symlinks followed) for an absolute path. A relative one is
 *  judged by its name: `permissionSubject` is synchronous and has no cwd. */
function targetFormat(path: string) {
  return nativeFormatFor(resolvedPathForFormatDecision(path));
}

function resolvedPathForFormatDecision(path: string): string {
  if (!isAbsolute(path)) return path;
  try {
    return realpathSync(path);
  } catch {
    return path; // doesn't exist yet (a brand-new file) or unreadable — judge the raw string
  }
}

/** Returns the resolved path, so a `*.docx`/`*.xlsx` permission rule matches a disguised symlink and
 *  the ask card shows the real file. */
function nativeSubjectFor(path: string): string | undefined {
  const resolved = resolvedPathForFormatDecision(path);
  return nativeFormatFor(resolved) ? resolved : undefined;
}

/** `outside` is a file in another folder: the person is asked first. Only an absolute path can be one;
 *  a relative path that escapes is refused by the store's containment check. */
export type OutsideCommentsVerdict =
  | { kind: 'inside' }
  | { kind: 'deny'; reason: string }
  | { kind: 'outside' };

export function outsideCommentsVerdict(toolName: string, args: unknown, cwd: string): OutsideCommentsVerdict {
  if (bareDocCommentsToolName(toolName) === null) return { kind: 'inside' };
  const p = (args as { path?: unknown } | null)?.path;
  if (typeof p !== 'string' || !isAbsolute(p)) return { kind: 'inside' };
  const verdict = checkPathGuard(p, cwd);
  if (verdict.kind === 'deny') return { kind: 'deny', reason: verdict.reason };
  if (verdict.kind !== 'external') return { kind: 'inside' };
  return { kind: 'outside' };
}

/** Derived from the same verdict the guard used, so a path it judged inside cannot reach outside. */
function scopeFor(path: string, ctx: ToolContext): { projectRoot?: string; outsideApproval?: OutsideApproval } {
  return outsideCommentsVerdict('ReadFileComments', { path }, ctx.cwd).kind === 'outside'
    ? { outsideApproval: OUTSIDE_FILE_APPROVED }
    : { projectRoot: ctx.cwd };
}

function formatComment(c: PersistedComment): string {
  const state = c.resolved ? 'resolved' : 'open';
  const status = c.status ? `, ${c.status}` : '';
  const replies = c.replies.length
    ? c.replies.map((r) => `    - ${r.author}: ${r.text}`).join('\n')
    : '    (no replies)';
  const history = c.history.length
    ? `\n  history:\n${c.history.map((h) => `    - ${h.action} by ${h.by}`).join('\n')}`
    : '';
  return `[${c.id}] ${c.author} — ${state}${status}\n  "${c.text}"\n  replies:\n${replies}${history}`;
}

const queuedText = (path: string) => `${path} is open in Office and its editor isn't ready yet. The change is queued and will be made as soon as it is.`;

export const ReadFileCommentsTool = defineTool({
  name: 'ReadFileComments',
  description: READ_FILE_COMMENTS_DESCRIPTION,
  shortDescription: 'List every comment on a file, with status, replies, and resolve history.',
  inputSchema: z.object({ path: PATH_FIELD }).strict(),
  // Ungated: a read never mutates the source file or its comment store, the
  // same reasoning Read/Grep/Glob already get tool-name-only matching for.
  permissionSubject: () => undefined,
  // No offset or limit exists, so this names no parameter.
  moreHint: 'There is no way to narrow this call — if a file has too many comments to show at once, '
    + 'ask the user which specific comment or thread matters and act on that one.',
  async execute(args, ctx): Promise<ToolResultPayload> {
    const gateErr = await gateProjectRoot(ctx);
    if (gateErr) return { text: `ReadFileComments failed: ${gateErr}`, isError: true };
    const format = targetFormat(args.path);
    const result = format
      ? await listNativeComments(format, { path: args.path, ...scopeFor(args.path, ctx) })
      : await listComments({ path: args.path, ...scopeFor(args.path, ctx) });
    if (!result.ok) return { text: `ReadFileComments failed: ${describeError(result)}`, isError: true };
    if (result.comments.length === 0) return { text: `No comments on ${args.path}.` };
    return { text: `${result.comments.length} comment(s) on ${args.path}:\n\n${result.comments.map(formatComment).join('\n\n')}` };
  },
});

export const ReplyToCommentTool = defineTool({
  name: 'ReplyToComment',
  normalizeInput: acceptId,
  description: REPLY_TO_COMMENT_DESCRIPTION,
  shortDescription: 'Reply to a comment on a file.',
  inputSchema: z.object({ path: PATH_FIELD, commentId: COMMENT_ID_FIELD, text: z.string().describe('The reply text.') }).strict(),
  // A Word/Excel comment edits the document itself, so it is gated by file path like Edit. Other files
  // only touch the `.youcoded/comments/` sidecar and match on the tool name alone.
  permissionSubject: (a) => nativeSubjectFor(a.path),
  async execute(args, ctx): Promise<ToolResultPayload> {
    const gateErr = await gateProjectRoot(ctx);
    if (gateErr) return { text: `ReplyToComment failed: ${gateErr}`, isError: true };
    const format = targetFormat(args.path);
    const change = { path: args.path, ...scopeFor(args.path, ctx), id: args.commentId, text: args.text, author: 'assistant' as const };
    const result = format ? await nativeComments.reply(format, change) : await replyToComment(change);
    if (!result.ok) return { text: `ReplyToComment failed: ${describeError(result)}`, isError: true };
    if ('queued' in result) return { text: queuedText(args.path) };
    return { text: `Reply added to comment ${args.commentId} on ${args.path}.` };
  },
});

export const ResolveCommentTool = defineTool({
  name: 'ResolveComment',
  normalizeInput: acceptId,
  description: RESOLVE_COMMENT_DESCRIPTION,
  shortDescription: 'Mark a comment on a file as resolved.',
  inputSchema: z.object({ path: PATH_FIELD, commentId: COMMENT_ID_FIELD }).strict(),
  permissionSubject: (a) => nativeSubjectFor(a.path),
  async execute(args, ctx): Promise<ToolResultPayload> {
    const gateErr = await gateProjectRoot(ctx);
    if (gateErr) return { text: `ResolveComment failed: ${gateErr}`, isError: true };
    const format = targetFormat(args.path);
    const change = { path: args.path, ...scopeFor(args.path, ctx), id: args.commentId, by: 'assistant' as const };
    const result = format ? await nativeComments.resolve(format, change) : await resolveComment(change);
    if (!result.ok) return { text: `ResolveComment failed: ${describeError(result)}`, isError: true };
    if ('queued' in result) return { text: queuedText(args.path) };
    return { text: `Comment ${args.commentId} on ${args.path} marked resolved.` };
  },
});

export const ReopenCommentTool = defineTool({
  name: 'ReopenComment',
  normalizeInput: acceptId,
  description: REOPEN_COMMENT_DESCRIPTION,
  shortDescription: 'Reopen a resolved comment on a file.',
  inputSchema: z.object({ path: PATH_FIELD, commentId: COMMENT_ID_FIELD }).strict(),
  permissionSubject: (a) => nativeSubjectFor(a.path),
  async execute(args, ctx): Promise<ToolResultPayload> {
    const gateErr = await gateProjectRoot(ctx);
    if (gateErr) return { text: `ReopenComment failed: ${gateErr}`, isError: true };
    const format = targetFormat(args.path);
    const change = { path: args.path, ...scopeFor(args.path, ctx), id: args.commentId, by: 'assistant' as const };
    const result = format ? await nativeComments.reopen(format, change) : await reopenComment(change);
    if (!result.ok) return { text: `ReopenComment failed: ${describeError(result)}`, isError: true };
    if ('queued' in result) return { text: queuedText(args.path) };
    return { text: `Comment ${args.commentId} on ${args.path} reopened.` };
  },
});

export const AddCommentTool = defineTool({
  name: 'AddComment',
  description: ADD_COMMENT_DESCRIPTION,
  shortDescription: "Leave a comment on this file — sparingly, only for something needing the user's decision.",
  inputSchema: z.object({ path: PATH_FIELD, selector: COMMENT_SELECTOR, text: z.string().describe('The comment text.') }).strict(),
  permissionSubject: (a) => nativeSubjectFor(a.path),
  async execute(args, ctx): Promise<ToolResultPayload> {
    const gateErr = await gateProjectRoot(ctx);
    if (gateErr) return { text: `AddComment failed: ${gateErr}`, isError: true };
    const format = targetFormat(args.path);
    const selector = args.selector as CommentSelector;
    const change = { path: args.path, ...scopeFor(args.path, ctx), selector, text: args.text, author: 'assistant' as const };
    const result = format ? await nativeComments.add(format, change) : await addComment(change);
    if (!result.ok) return { text: `AddComment failed: ${describeError(result)}`, isError: true };
    if ('queued' in result) return { text: queuedText(args.path) };
    return { text: `Comment added to ${args.path} (id: ${result.id}).` };
  },
});

export const MoveCommentTool = defineTool({
  name: 'MoveComment',
  normalizeInput: acceptId,
  description: MOVE_COMMENT_DESCRIPTION,
  shortDescription: "Repoint a comment's anchor after the text or cell it referenced changed.",
  inputSchema: z.object({ path: PATH_FIELD, commentId: COMMENT_ID_FIELD, newSelector: COMMENT_SELECTOR }).strict(),
  permissionSubject: (a) => nativeSubjectFor(a.path),
  async execute(args, ctx): Promise<ToolResultPayload> {
    const gateErr = await gateProjectRoot(ctx);
    if (gateErr) return { text: `MoveComment failed: ${gateErr}`, isError: true };
    const format = targetFormat(args.path);
    const newSelector = args.newSelector as CommentSelector;
    const change = { path: args.path, ...scopeFor(args.path, ctx), id: args.commentId, newSelector };
    const result = format ? await nativeComments.move(format, change) : await moveComment(change);
    if (!result.ok) return { text: `MoveComment failed: ${describeError(result)}`, isError: true };
    if ('queued' in result) return { text: queuedText(args.path) };
    // Only an Excel move changes the id (it embeds the cell); state it so follow-up calls use it.
    const newId = (result as { ok: true; id?: string }).id;
    return {
      text: newId !== undefined
        ? `Comment ${args.commentId} on ${args.path} repointed (new id: ${newId}).`
        : `Comment ${args.commentId} on ${args.path} repointed.`,
    };
  },
});

