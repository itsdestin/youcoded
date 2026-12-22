// Word and Excel comments live inside the file; every other type uses the sidecar store
// (doc-comments-store.ts). Desktop IPC, the remote socket, the assistant's tools and the Claude Code
// request queue all reach native files through here, so they cannot disagree.
import { promises as fs } from 'fs';
// Type-only: the two readers pull in jszip and an XML parser, so they load on first use.
import type { DocxReadResult } from './docx-comments';
import type { XlsxReadResult } from './xlsx-comments';
import { resolveSourceFilePath, resolveNativeFormat, type Refusal } from './doc-comments-store';
import { authorizeBytesRead } from '../artifacts/read-service';
import type { CommentAuthor, CommentReply, CommentSelector } from '../../shared/doc-comments-types';
// A file open in Office is changed through its editor (live-comments.ts).
import { liveAdd, liveDeleteReply, liveEdit, liveEditReply, liveList, liveMove, liveReply, liveSimple } from './live-comments';
// `resolveNativeFormat` decides on the real target (symlinks followed); `nativeFormatFor` only on the
// name as written.
import type { NativeFormat } from './native-format';
export { nativeFormatFor, type NativeFormat } from './native-format';
export { resolveNativeFormat };

/** The live-comments target for a resolved native file (live-comments.ts). */
const native = (format: NativeFormat, absolutePath: string, path: string) => ({ format, absolutePath, path });
/** A change kept for an Office editor that could not take it yet (live-comments.ts). */
type Queued = { ok: true; queued: true };

/** Security: proof the person approved this outside file. A symbol, so no window or socket message can
 *  carry it. Set only by the assistant's comment tools and the Claude Code queue, each after the
 *  outside-file card was answered (or in a chat that skips permissions). */
export const OUTSIDE_FILE_APPROVED: unique symbol = Symbol('outside-file-approved');
export type OutsideApproval = typeof OUTSIDE_FILE_APPROVED;

/** With no `projectRoot`, any absolute path resolves (safe for a sidecar, which is only a hash of it).
 *  Reading or writing the file's own bytes is refused unless the app already tracks it. */
export type UntrackedSourceRefusal = { ok: false; error: 'path-not-tracked' };

/** The containment gate for a native file's bytes: inside `projectRoot` when one is given, otherwise a
 *  file the app already tracks (or one approved on the outside-file card). A write is at least as
 *  sensitive as a read, so both use this. */
async function resolveTarget(
  args: Target
): Promise<{ ok: true; absolutePath: string } | Refusal | UntrackedSourceRefusal> {
  const resolved = await resolveSourceFilePath(args);
  if (!resolved.ok) return resolved;
  if (!args.projectRoot && args.outsideApproval !== OUTSIDE_FILE_APPROVED) {
    const auth = await authorizeBytesRead(resolved.absolutePath);
    if (!auth.ok) return { ok: false, error: 'path-not-tracked' };
  }
  return resolved;
}

interface Target { path: string; projectRoot?: string; outsideApproval?: OutsideApproval }
type Failure = Refusal | UntrackedSourceRefusal | { ok: false; error: string; features?: string[] };
type Outcome<T> = Promise<T | Failure | Queued>;
type ById = Target & { id: string };

/** Each format's file writers, loaded on first use (see the import note above). */
async function fileWriters(format: NativeFormat): Promise<Record<string, (args: any) => Promise<any>>> {
  if (format === 'docx') {
    const m = await import('./docx-comments');
    return { add: m.addDocxComment, reply: m.replyToDocxComment, resolve: m.resolveDocxComment, reopen: m.reopenDocxComment, move: m.moveDocxComment, edit: m.editDocxComment, editReply: m.editDocxReply, delete: m.deleteDocxComment, deleteReply: m.deleteDocxReply };
  }
  const m = await import('./xlsx-comments');
  return { add: m.addXlsxComment, reply: m.replyToXlsxComment, resolve: m.resolveXlsxComment, reopen: m.reopenXlsxComment, move: m.moveXlsxComment, edit: m.editXlsxComment, editReply: m.editXlsxReply, delete: m.deleteXlsxComment, deleteReply: m.deleteXlsxReply };
}

/** One operation: gate the target, then do it in the Office editor holding the file (`live`),
 *  or in the file itself when none does. */
function operation<A extends Target, R>(
  name: string,
  live: (target: ReturnType<typeof native>, args: A, file: () => Promise<any>) => Promise<unknown>
) {
  return async (format: NativeFormat, args: A): Outcome<R> => {
    const resolved = await resolveTarget(args);
    if (!resolved.ok) return resolved;
    const file = async () => (await fileWriters(format))[name]({ ...args, absolutePath: resolved.absolutePath });
    return ((await live(native(format, resolved.absolutePath, args.path), args, file)) ?? file()) as Outcome<R>;
  };
}

/** Every change to a comment inside a Word or Excel file. `by` on resolve/reopen is unused: neither
 *  format records who did it. */
export const nativeComments = {
  add: operation<Target & { selector: CommentSelector; text: string; author: CommentAuthor }, { ok: true; id: string; text: string }>('add', liveAdd),
  reply: operation<ById & { text: string; author: CommentAuthor }, { ok: true; reply: CommentReply }>('reply', liveReply),
  resolve: operation<ById & { by: CommentAuthor }, { ok: true }>('resolve', (t, a, file) => liveSimple(t, 'resolve', a.id, file)),
  reopen: operation<ById & { by: CommentAuthor }, { ok: true }>('reopen', (t, a, file) => liveSimple(t, 'reopen', a.id, file)),
  /** An Excel id embeds the cell, so a move answers with the new one; a Word id does not change. */
  move: operation<ById & { newSelector: CommentSelector }, { ok: true; id?: string }>('move', liveMove),
  edit: operation<ById & { text: string }, { ok: true; text: string }>('edit', liveEdit),
  editReply: operation<ById & { replyId: string; text: string }, { ok: true; reply: CommentReply }>('editReply', liveEditReply),
  delete: operation<ById, { ok: true }>('delete', (t, a, file) => liveSimple(t, 'delete', a.id, file)),
  deleteReply: operation<ById & { replyId: string }, { ok: true }>('deleteReply', liveDeleteReply),
};

/** `path` in the answer is the caller's own, not the resolved one, as every comment record carries. */
export async function listNativeComments(
  format: NativeFormat,
  args: { path: string; projectRoot?: string; outsideApproval?: OutsideApproval }
): Promise<DocxReadResult | XlsxReadResult | Refusal | UntrackedSourceRefusal | { ok: false; error: 'read-failed' }> {
  const resolved = await resolveTarget(args);
  if (!resolved.ok) return resolved;
  // Open in Office: its editor's comments, including those not saved yet (live-comments.ts).
  const live = await liveList(native(format, resolved.absolutePath, args.path), async () => null);
  if (live && !('queued' in live)) return live;
  let bytes: Buffer;
  try {
    bytes = await fs.readFile(resolved.absolutePath);
  } catch {
    // A resolved-but-unreadable path (permissions, or removed between
    // containment check and read) — an honest, typed refusal, never a thrown
    // exception into the IPC layer.
    return { ok: false, error: 'read-failed' };
  }
  return format === 'docx' ? (await import('./docx-comments')).readDocxComments(bytes, args.path) : (await import('./xlsx-comments')).readXlsxComments(bytes, args.path);
}
