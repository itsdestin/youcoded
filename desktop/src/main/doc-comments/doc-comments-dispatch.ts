// The docComments:* IPC dispatch point — T3 of the doc-comments build
// (docs/archive/specs/2026-09-26-doc-comments-build-design.md §1.1, §3.2,
// §4.1). Word (.docx) and Excel (.xlsx) files do NOT get a `PersistedComment`
// sidecar row — their comments live inside the file itself and are read in
// their own format (T10's docx-comments.ts, T12's xlsx-comments.ts). Every
// OTHER file type keeps using the sidecar store (T1, doc-comments-store.ts).
//
// WHY this is its own module rather than inlined in doc-comments/ipc-
// handlers.ts: BOTH desktop IPC (ipc-handlers.ts, via registerDocComments
// Handlers) and the remote WS surface (remote-server.ts) need to make this
// SAME by-extension decision identically — a fork here would let one surface
// silently disagree with the other about which files are sidecar-backed.
//
// .docx WRITES (T11, docs/active/specs/2026-09-26-doc-comments-build-
// design.md §3.3) and .xlsx WRITES (T13, §4.3) are both real as of this
// module's `addNativeDocxComment`/`addNativeXlsxComment` etc. below — neither
// native format refuses any more. The by-extension dispatch pattern is
// unchanged: this is still the ONE place both desktop IPC (ipc-handlers.ts)
// and the remote WS surface (remote-server.ts) decide which files are
// native-format vs. sidecar-backed.
import { promises as fs } from 'fs';
// WHY (launch speed, 2026-12-01): docx-comments / xlsx-comments pull in jszip and the linkedom XML
// parser (~100 ms at startup, more on the phone). They are only needed once a Word/Excel comment is
// actually read or written, so they load on that first use (every call site below is already async).
import type { DocxReadResult } from './docx-comments';
import type { XlsxReadResult } from './xlsx-comments';
import { resolveSourceFilePath, resolveNativeFormat, type Refusal } from './doc-comments-store';
import { authorizeBytesRead } from '../artifacts/read-service';
import type { CommentAuthor, CommentReply, CommentSelector } from '../../shared/doc-comments-types';
// Finish plan Task 6: while Office has the file open, comments go through its editor (see
// live-comments.ts) — a write to the file itself would be erased by the editor's next autosave.
import { liveAdd, liveDeleteReply, liveEdit, liveEditReply, liveList, liveMove, liveReply, liveSimple } from './live-comments';
// T3 follow-up (design §1.5's new per-document watcher): `nativeFormatFor`
// moved to its own module so `doc-comments-store.ts` can reuse it without a
// circular import (this file already imports FROM doc-comments-store.ts).
// Re-exported here so every existing caller (`ipc-handlers.ts`,
// `remote-server.ts`) keeps importing it from this module, unchanged.
//
// `resolveNativeFormat` (review finding #5, 2026-09-27): the SAME decision,
// but on the caller's path AFTER it's been resolved to its real target
// (following any symlink) — re-exported so every dispatch-decision call site
// can switch to it without a second import. `nativeFormatFor` itself stays
// exported too: `doc-comments-store.ts`'s own containment/locate logic still
// needs the plain, synchronous, no-I/O version internally.
import type { NativeFormat } from './native-format';
export { nativeFormatFor, type NativeFormat } from './native-format';
export { resolveNativeFormat };

/** The live-comments target for a resolved native file (live-comments.ts). */
const native = (format: NativeFormat, absolutePath: string, path: string) => ({ format, absolutePath, path });
/** A change kept for an Office editor that could not take it yet (live-comments.ts). */
type Queued = { ok: true; queued: true };

/** Card #207: "the person approved this outside file on the outside-file
 *  card." With no `projectRoot`, a Word/Excel target is otherwise accepted only
 *  when the app already tracks it (`authorizeBytesRead`: a file the person
 *  opened). A symbol, so nothing from a window or the remote socket can carry
 *  it (neither IPC nor JSON can send one); only two main-process callers set
 *  it, each only after the card was answered (or the chat skips permissions):
 *  the app assistant's comment tools (harness-session.ts asks first) and the
 *  Claude Code request queue (pending-mutation-queue.ts: the request carries
 *  the chat's own secret, and Claude Code ran the tool only after the ask). */
export const OUTSIDE_FILE_APPROVED: unique symbol = Symbol('outside-file-approved');
export type OutsideApproval = typeof OUTSIDE_FILE_APPROVED;

/** F1 fix (post-T3 build review, blocker): the no-`projectRoot` fallback in
 *  `resolveSourceFilePath` resolves and returns ANY absolute path the caller
 *  names, with no containment of its own — that fallback is deliberately open
 *  for the JSON *sidecar* location (§1.4: "no containment check applies here:
 *  there is no root to escape, only a hash of wherever the caller says the
 *  file is"), which never exposes the target file's own content. Reading
 *  actual file BYTES to parse as docx/xlsx is a materially different
 *  operation, so it refuses here instead. */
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

/** `docComments:list` for a `.docx`/`.xlsx` target: resolve the SOURCE file's
 *  own containment-verified absolute path (never a sidecar — there isn't
 *  one), read its bytes, and hand them to the matching T10/T12 reader. The
 *  reader's own `path` argument is the caller's ORIGINAL (project-relative or
 *  fallback-absolute) `path` — the same value every `PersistedComment.path`
 *  elsewhere in this feature carries (§1.1), not the resolved absolute one. */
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
