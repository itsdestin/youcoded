// The docComments:* channels, one body for the computer's windows and a phone.
// Every change: `path` present, then `projectRoot` known (doc-comments-gate.ts), then the other
// fields, then the file's real format. Watches are kept per subscriber and dropped when it goes away.
import { DOC_COMMENTS_IPC } from '../doc-comments/ipc-channels';
import {
  listComments, addComment, replyToComment, resolveComment, reopenComment, moveComment, editComment, editReply,
  deleteComment, deleteReply, resolveWatchTarget,
} from '../doc-comments/doc-comments-store';
import { watchComments, unwatchComments, dropDocCommentsSubscriber } from '../doc-comments/doc-comments-watcher';
import {
  resolveNativeFormat, listNativeComments, nativeComments,
} from '../doc-comments/doc-comments-dispatch';
import { refuseUnknownProjectRoot, isValidCommentSelectorShape, missingSelectorField } from '../doc-comments/doc-comments-gate';
import { defineChannel, type MainChannelCtx, type MainChannelDef } from './channel-def';

const optStr = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 ? v : undefined);
/** A missing or non-string field reads as `null`, never the text "undefined". */
const reqStr = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
const missingField = (field: string) => ({ ok: false as const, error: 'missing-field' as const, field });

/** An open session's own folder counts as a known project root. */
const sessionRoots = (ctx: MainChannelCtx): readonly string[] => ctx.remote?.sessionRoots() ?? ctx.desktop?.sessionRoots() ?? [];

type Format = 'docx' | 'xlsx' | null;
/** The native operation for a Word/Excel file, else the sidecar store's. */
type Op = (a: any) => Promise<any>;
const byFormat = (format: Format, name: keyof typeof nativeComments, sidecar: Op): Op =>
  format ? (a) => (nativeComments[name] as (f: 'docx' | 'xlsx', a: any) => Promise<any>)(format, a) : sidecar;

/** One mutation: the shared checks, then `call` with the already-validated string fields. */
async function mutate(
  p: any,
  ctx: MainChannelCtx,
  required: readonly string[],
  call: (format: Format, a: Record<string, any>) => Promise<any>,
  /** add only: the selector's shape, checked once the other required fields are present. */
  extraCheck?: (p: any) => object | null,
): Promise<any> {
  const filePath = reqStr(p?.path);
  if (filePath === null) return missingField('path');
  const projectRoot = optStr(p?.projectRoot);
  const gated = await refuseUnknownProjectRoot(projectRoot, sessionRoots(ctx));
  if (gated) return gated;
  const fields: Record<string, string> = {};
  for (const key of required) {
    const v = reqStr(p?.[key]);
    if (v === null) return missingField(key);
    fields[key] = v;
  }
  const bad = extraCheck?.(p);
  if (bad) return bad;
  // The format is decided on the real target (symlinks followed), never the path as written.
  const format = await resolveNativeFormat(filePath, projectRoot);
  return call(format, { path: filePath, projectRoot, ...fields });
}

/** The windows whose destroy hook is already armed (one hook per window, however many files it watches). */
const watchedSenders = new Set<number>();

// Unwatch releases the remembered target and does not re-authorize: once a file is deleted or its
// project forgotten, that would fail and leak the watcher toward the 32-document cap.
import type { CommentsWatchTarget } from '../doc-comments/doc-comments-store';
const watchedTargets = new Map<string, CommentsWatchTarget[]>();
// WHY: a phone's per-socket id has no 'destroyed' hook like a window, so remote-server calls this when the socket
// closes; otherwise every reconnect would leave its old keys in watchedTargets forever.
export function forgetWatchedTargetsFor(id: number): void {
  for (const k of [...watchedTargets.keys()]) if (k.startsWith(`${id}\0`)) watchedTargets.delete(k);
}
/** Test-only: how many bookkeeping keys are held. */
export const __watchedTargetKeyCountForTest = (): number => watchedTargets.size;
const watchMemoKey = (id: number, filePath: string, projectRoot: string | undefined) => `${id}\0${filePath}\0${projectRoot ?? ''}`;

export const docCommentsChannels: MainChannelDef[] = [
  defineChannel({
    name: DOC_COMMENTS_IPC.LIST, kind: 'handle',
    handler: async (p, ctx) => {
      const filePath = reqStr(p?.path);
      if (filePath === null) return missingField('path');
      const projectRoot = optStr(p?.projectRoot);
      const gated = await refuseUnknownProjectRoot(projectRoot, sessionRoots(ctx));
      if (gated) return gated;
      const format = await resolveNativeFormat(filePath, projectRoot);
      return format ? listNativeComments(format, { path: filePath, projectRoot }) : listComments({ path: filePath, projectRoot });
    },
  }),

  defineChannel({
    name: DOC_COMMENTS_IPC.ADD, kind: 'handle',
    handler: (p, ctx) => mutate(p, ctx, ['text'],
      (f, a) => byFormat(f, 'add', (x: any) => addComment({ ...x, id: optStr(p?.id) }))
        ({ ...a, selector: p?.selector, author: p?.author }),
      // A missing or malformed selector is refused, never stored.
      (q) => (isValidCommentSelectorShape(q?.selector) ? null : missingSelectorField())),
  }),
  defineChannel({ name: DOC_COMMENTS_IPC.REPLY, kind: 'handle', handler: (p, ctx) => mutate(p, ctx, ['id', 'text'], (f, a) => byFormat(f, 'reply', replyToComment)({ ...a, author: p?.author })) }),
  defineChannel({ name: DOC_COMMENTS_IPC.RESOLVE, kind: 'handle', handler: (p, ctx) => mutate(p, ctx, ['id'], (f, a) => byFormat(f, 'resolve', resolveComment)({ ...a, by: p?.by })) }),
  defineChannel({ name: DOC_COMMENTS_IPC.REOPEN, kind: 'handle', handler: (p, ctx) => mutate(p, ctx, ['id'], (f, a) => byFormat(f, 'reopen', reopenComment)({ ...a, by: p?.by })) }),
  defineChannel({ name: DOC_COMMENTS_IPC.MOVE, kind: 'handle', handler: (p, ctx) => mutate(p, ctx, ['id'], (f, a) => byFormat(f, 'move', moveComment)({ ...a, newSelector: p?.newSelector })) }),
  defineChannel({ name: DOC_COMMENTS_IPC.EDIT, kind: 'handle', handler: (p, ctx) => mutate(p, ctx, ['id', 'text'], (f, a) => byFormat(f, 'edit', editComment)(a)) }),
  defineChannel({ name: DOC_COMMENTS_IPC.EDIT_REPLY, kind: 'handle', handler: (p, ctx) => mutate(p, ctx, ['id', 'replyId', 'text'], (f, a) => byFormat(f, 'editReply', editReply)(a)) }),
  defineChannel({ name: DOC_COMMENTS_IPC.DELETE, kind: 'handle', handler: (p, ctx) => mutate(p, ctx, ['id'], (f, a) => byFormat(f, 'delete', deleteComment)(a)) }),
  defineChannel({ name: DOC_COMMENTS_IPC.DELETE_REPLY, kind: 'handle', handler: (p, ctx) => mutate(p, ctx, ['id', 'replyId'], (f, a) => byFormat(f, 'deleteReply', deleteReply)(a)) }),

  // ── Watch / unwatch: a chokidar relay, refcounted per subscriber ──
  // A crashed or closed renderer never sends unwatch, so its refs are dropped when it is destroyed (a phone: when its
  // socket closes) — the same precedent as artifacts:watch-project and git:watch.
  defineChannel({
    name: DOC_COMMENTS_IPC.WATCH, kind: 'handle',
    handler: async (p, ctx) => {
      const filePath = reqStr(p?.path);
      if (filePath === null) return missingField('path');
      const projectRoot = optStr(p?.projectRoot);
      const gated = await refuseUnknownProjectRoot(projectRoot, sessionRoots(ctx));
      if (gated) return gated;
      const target = await resolveWatchTarget({ path: filePath, projectRoot });
      if (!target.ok) return target;
      if (ctx.remote) {
        const rid = ctx.remote.docCommentsSubscriberId();
        const k = watchMemoKey(rid, filePath, projectRoot);
        watchedTargets.set(k, [...(watchedTargets.get(k) ?? []), target.target]);
        return watchComments(target.target, rid);
      }
      const sender = ctx.sender;
      if (!sender) return { ok: false as const, error: 'no-window' };
      if (!watchedSenders.has(sender.id)) {
        watchedSenders.add(sender.id);
        sender.once?.('destroyed', () => {
          watchedSenders.delete(sender.id);
          dropDocCommentsSubscriber(sender.id);
          forgetWatchedTargetsFor(sender.id);
        });
      }
      const wk = watchMemoKey(sender.id, filePath, projectRoot);
      watchedTargets.set(wk, [...(watchedTargets.get(wk) ?? []), target.target]);
      return watchComments(target.target, sender.id);
    },
  }),
  defineChannel({
    name: DOC_COMMENTS_IPC.UNWATCH, kind: 'handle',
    handler: async (p, ctx) => {
      const filePath = reqStr(p?.path);
      if (filePath === null) return missingField('path');
      const projectRoot = optStr(p?.projectRoot);
      // Release what this subscriber actually registered first, before any gate that could now refuse.
      const uid = ctx.remote ? ctx.remote.currentDocCommentsId() : ctx.sender?.id;
      if (uid !== undefined) {
        const mk = watchMemoKey(uid, filePath, projectRoot);
        const list = watchedTargets.get(mk);
        if (list?.length) {
          const t = list.pop()!;
          if (list.length === 0) watchedTargets.delete(mk);
          unwatchComments(t, uid);
          return { ok: true as const };
        }
      }
      const gated = await refuseUnknownProjectRoot(projectRoot, sessionRoots(ctx));
      if (gated) return gated;
      const target = await resolveWatchTarget({ path: filePath, projectRoot });
      if (target.ok) {
        // A phone that never watched has no id to drop; a window is always known.
        const id = ctx.remote ? ctx.remote.currentDocCommentsId() : ctx.sender?.id;
        if (id !== undefined) unwatchComments(target.target, id);
      }
      return { ok: true as const };
    },
  }),
];
