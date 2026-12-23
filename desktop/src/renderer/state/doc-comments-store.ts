// Document comments: Docs/Word-style markup on a file's own text, hydrated and mutated over
// the docComments:* IPC surface (main: src/main/doc-comments/*).
//
// Module-level store, no Context. Comments are kept per (project, path) key, and each
// useDocComments reader gets a per-key snapshot that keeps its identity until that key
// changes, so one file's edit does not re-render every open comments pane.
import { useEffect, useSyncExternalStore } from 'react';
import { useOnScreen } from './on-screen-context';
import { isUnsupportedHere } from '../utils/ipc-error';
import type {
  CommentAuthor as SharedCommentAuthor,
  CellSelector,
  CommentSelector,
  PersistedComment,
  TextQuoteSelector,
} from '../../shared/doc-comments-types';
import { newId } from '../utils/new-id';

export type CommentAuthor = SharedCommentAuthor;

interface CommentReply {
  id: string;
  author: CommentAuthor;
  text: string;
  createdAt: number;
}

export interface DocComment {
  id: string;
  /** Matches ArtifactViewProps.path. */
  path: string;
  /** The selected text; the in-document <mark> matches it. */
  quote: string;
  /** e.g. "lines 12-18 · plan.md", or just the file name when there is no line mapping. */
  sourceLabel: string;
  startLine?: number;
  endLine?: number;
  /** Spreadsheet comments anchor to a cell ("B4"), not a text span; `quote` records the
   *  cell's value for the assistant. */
  cell?: string;
  sheet?: string;
  text: string;
  author: CommentAuthor;
  createdAt: number;
  replies: CommentReply[];
  resolved: boolean;
  resolvedBy: CommentAuthor | null;
  resolvedAt: number | null;
  /** Set client-side only, by whichever view holds the live text (use-quote-marks.ts,
   *  use-code-comment-anchors.ts). 'unchecked' = too large to run anchoring at all, which
   *  is not the same claim as 'detached'. */
  status?: 'anchored' | 'detached' | 'unchecked';
  /** The selector's disambiguation context, read by the anchoring pass. */
  selectorPrefix?: string;
  selectorSuffix?: string;
  selectorOccurrence?: number;
  /** The last failed mutation of THIS comment, shown inline with Retry (never a toast). */
  error?: { message: string; onRetry: () => void };
}

export function basenameOf(path: string): string {
  return path.replace(/\\/g, '/').split('/').pop() || path;
}

// ── Wire shape (PersistedComment) <-> renderer shape (DocComment) ──

function sourceLabelFor(path: string, selector: CommentSelector): string {
  const base = basenameOf(path);
  if (selector.kind === 'cell') {
    const { cell, sheet } = selector.selector;
    return sheet ? `${sheet} · ${cell} · ${base}` : `${cell} · ${base}`;
  }
  const [start, end] = selector.lineHint ?? [];
  if (start == null) return base;
  return start === end || end == null ? `line ${start} · ${base}` : `lines ${start}-${end} · ${base}`;
}

/** Latest 'resolved' entry of the wire history; the cards only need that pair. */
function lastResolution(history: PersistedComment['history']): { by: CommentAuthor; at: number } | null {
  for (let i = history.length - 1; i >= 0; i--) {
    if (history[i].action === 'resolved') return { by: history[i].by, at: history[i].at };
  }
  return null;
}

function fromPersisted(p: PersistedComment): DocComment {
  const resolution = p.resolved ? lastResolution(p.history) : null;
  const cell = p.selector.kind === 'cell' ? p.selector.selector : undefined;
  const textSel = p.selector.kind === 'text' ? p.selector.selector : undefined;
  const [startLine, endLine] = p.selector.kind === 'text' ? p.selector.lineHint ?? [] : [];
  return {
    id: p.id,
    path: p.path,
    quote: textSel?.exact ?? '',
    sourceLabel: sourceLabelFor(p.path, p.selector),
    startLine,
    endLine,
    cell: cell?.cell,
    sheet: cell?.sheet,
    text: p.text,
    author: p.author,
    createdAt: p.createdAt,
    replies: p.replies,
    resolved: p.resolved,
    resolvedBy: resolution?.by ?? null,
    resolvedAt: resolution?.at ?? null,
    status: p.status,
    // The anchoring pass needs prefix/suffix/occurrence to disambiguate a repeated phrase.
    selectorPrefix: textSel?.prefix,
    selectorSuffix: textSel?.suffix,
    selectorOccurrence: textSel?.occurrence,
  };
}

/** Builds the `docComments:add` selector. Callers with a DOM compute prefix/suffix/
 *  occurrence at selection time: once written, a repeated phrase's copies can't be told
 *  apart without them. Cell comments leave them empty. */
function selectorFor(
  quote: string,
  opts?: { startLine?: number; endLine?: number; cell?: string; sheet?: string; prefix?: string; suffix?: string; occurrence?: number },
): CommentSelector {
  if (opts?.cell) {
    const cellSel: CellSelector = { type: 'CellSelector', cell: opts.cell, sheet: opts.sheet };
    return { kind: 'cell', selector: cellSel };
  }
  const textSel: TextQuoteSelector = {
    type: 'TextQuoteSelector',
    exact: quote,
    prefix: opts?.prefix ?? '',
    suffix: opts?.suffix ?? '',
    occurrence: opts?.occurrence ?? 0,
  };
  return {
    kind: 'text',
    selector: textSel,
    lineHint: opts?.startLine != null ? [opts.startLine, opts.endLine ?? opts.startLine] : undefined,
  };
}

// ── IPC access: best-effort, never throws into a caller ────────────────────
// Mutations update locally at once and persist in the background. `window.claude` is absent
// in plain unit tests, where the store must still work.
interface DocCommentsIpc {
  list: (path: string, projectRoot?: string) => Promise<unknown>;
  // `id` is renderer-minted, so the optimistic id and the persisted id are the same.
  add: (path: string, selector: unknown, text: string, author: string, projectRoot?: string, id?: string) => Promise<unknown>;
  reply: (path: string, id: string, text: string, author: string, projectRoot?: string) => Promise<unknown>;
  resolve: (path: string, id: string, by: string, projectRoot?: string) => Promise<unknown>;
  reopen: (path: string, id: string, by: string, projectRoot?: string) => Promise<unknown>;
  move: (path: string, id: string, newSelector: unknown, projectRoot?: string) => Promise<unknown>;
  // Anyone's comment or reply may be edited or deleted, so no author argument.
  edit: (path: string, id: string, text: string, projectRoot?: string) => Promise<unknown>;
  editReply: (path: string, id: string, replyId: string, text: string, projectRoot?: string) => Promise<unknown>;
  delete: (path: string, id: string, projectRoot?: string) => Promise<unknown>;
  deleteReply: (path: string, id: string, replyId: string, projectRoot?: string) => Promise<unknown>;
  watch: (path: string, projectRoot?: string) => Promise<unknown>;
  unwatch: (path: string, projectRoot?: string) => Promise<unknown>;
  // `projectRoot` says which project's copy of a shared relative path changed; undefined =
  // the per-machine loose-file store.
  onChanged: (cb: (evt: { path: string; projectRoot?: string }) => void) => () => void;
}

function getIpc(): DocCommentsIpc | null {
  if (typeof window === 'undefined') return null;
  const bridge = window.claude?.docComments;
  return bridge && typeof bridge.list === 'function' ? (bridge as DocCommentsIpc) : null;
}

// `text`: a docx/xlsx add may strip XML-illegal characters, so this is what was saved.
type MutationResult = { ok: true; id?: string; text?: string; reply?: CommentReply } | { ok: false; error?: string; field?: string; features?: string[] };

/** A mutation can reject (remote) or resolve `{ok:false}` (preload); both mean it did not
 *  happen. */
async function callMutation(fn: () => Promise<unknown>): Promise<MutationResult> {
  try {
    const res = await fn();
    if (res && typeof res === 'object' && ((res as any).ok === false || (res as any).ok === true)) {
      return res as MutationResult;
    }
    return { ok: true };
  } catch (e: any) {
    return { ok: false, error: e?.message };
  }
}

/** Specific where the code names a known cause, general otherwise; never a guessed one. */
function describeError(res: Exclude<MutationResult, { ok: true }>, fallback = "Error: this comment couldn't be saved."): string {
  switch (res.error) {
    case 'missing-field': return `Something needed to save this comment (${res.field ?? 'a field'}) was missing.`;
    case 'unknown-project-root': return "This folder isn't one YouCoded recognizes yet.";
    case 'path-outside-project': return 'That file is outside this project.';
    case 'path-not-absolute': return "Couldn't place this comment — the file's location wasn't clear.";
    case 'lock-timeout': return 'Another change is being saved to this file right now.';
    case 'comment-not-found': return "This comment couldn't be found anymore.";
    case 'sidecar-corrupt': return "This file's saved comments can't be read right now.";
    // Android-only code: a failed write, as opposed to an unreadable sidecar.
    case 'sidecar-write-failed': return "This file's saved comments couldn't be saved right now.";
    case 'path-not-tracked': return "This file isn't part of an open project or tracked file.";
    case 'invalid-id': return "Couldn't save this comment — its id wasn't valid.";
    case 'duplicate-id': return 'A comment with this id already exists.';
    case 'read-failed': return "Couldn't read this file.";
    case 'invalid-docx': return "This Word file doesn't look valid.";
    case 'invalid-xlsx': return "This Excel file doesn't look valid.";
    case 'missing-document-part': return 'This Word document is missing a part comments need.';
    // Only ever a real size overflow; other stream failures are 'invalid-docx'/'-xlsx'.
    case 'archive-too-large': return 'This file is too large to open safely.';
    // Also fire for Excel cell selectors, so the wording stays format-neutral.
    case 'invalid-selector':
    case 'selector-not-found':
      return 'That location is no longer valid in this file.';
    case 'sheet-not-found': return 'That sheet no longer exists in this workbook.';
    // One thread per cell.
    case 'cell-already-has-comment':
      return 'This cell already has a comment. Reply to it, or add your new comment to a different cell.';
    case 'destination-cell-occupied':
      return 'The destination cell already has a comment. Choose a different cell to move this one to.';
    // Refused by policy: no threaded comment on top of a legacy Note.
    case 'cell-has-note':
      return 'This cell already has a note. Add your comment to a different cell, or remove the note in Excel first.';
    // Two threads share one GUID; refuse rather than pick by scan order.
    case 'ambiguous-comment-id':
      return "More than one comment thread in this file matches that id, so YouCoded won't guess which one to change.";
    // Record-count ceiling.
    case 'too-many-comments':
      return 'This workbook has more comments than YouCoded can safely open for editing.';
    // The in-place xlsx write refuses comment wiring it can't safely edit.
    case 'ambiguous-comment-wiring':
      return "This workbook's existing comments are set up in an unusual way YouCoded doesn't recognize, so it won't risk editing them.";
    // The whole-workbook id search hit its byte budget (not a file-size limit).
    case 'comment-scan-too-large':
      return "This workbook is too large for YouCoded to search for this comment right now.";
    case 'backup-failed': return "Couldn't make a safety copy before saving, so nothing was changed.";
    case 'write-failed': return "Couldn't save this change to the file.";
    case 'verify-failed': return "Saved, but the file didn't check out afterward, so the change was undone.";
    // A Word/Excel/LibreOffice lock file sits beside the target.
    case 'file-open-elsewhere':
      return 'This file looks open in another app. Close it there, then try again.';
    case 'not-yet-supported': return "This kind of comment isn't supported yet.";
    case 'not-implemented-on-mobile': return "This isn't available on the phone yet.";
    default: return fallback;
  }
}

// ── Per-(project, path) keying ────────────────────────────────────────────
// Keyed by both: two projects sharing a relative path would otherwise merge comments and
// share one watch refcount. \u0000 cannot appear in either.
function keyFor(path: string, projectRoot: string | undefined): string {
  // Fold backslashes: main pushes `/`, a Windows caller may subscribe with `\`.
  return `${projectRoot ?? ''}\u0000${path.replace(/\\/g, '/')}`;
}
function projectRootOfKey(key: string): string | undefined {
  const root = key.slice(0, key.indexOf('\u0000'));
  return root || undefined;
}

const EMPTY_COMMENTS: readonly DocComment[] = [];

interface Snap {
  commentsByKey: Record<string, DocComment[]>;
  focusId: string | null;
  showResolvedByKey: Record<string, boolean>;
  /** Why a file's comments could not be read, so the panel never shows that as "none yet". */
  loadErrorByKey: Record<string, string | undefined>;
}

function emptySnap(): Snap {
  return { commentsByKey: {}, focusId: null, showResolvedByKey: {}, loadErrorByKey: {} };
}

let snap: Snap = emptySnap();
const subs = new Set<() => void>();
/** id -> key, kept in step with `commentsByKey`: mutations are called with just an id. */
const commentKeyIndex = new Map<string, string>();

function publish(patch: Partial<Snap>) {
  snap = { ...snap, ...patch };
  for (const s of subs) s();
}

/** Replaces only this key's array, so other files' snapshots stay identical. */
function publishKey(key: string, comments: DocComment[]): void {
  publish({ commentsByKey: { ...snap.commentsByKey, [key]: comments } });
}

function subscribe(cb: () => void): () => void {
  subs.add(cb);
  return () => subs.delete(cb);
}

/** The per-key view `useSyncExternalStore` reads, rebuilt only when this key's comments,
 *  showResolved flag or focus change. */
interface KeySnap {
  comments: DocComment[];
  focusId: string | null;
  showResolved: boolean;
  loadError: string | undefined;
}
const keySnapCache = new Map<string, KeySnap>();

function getKeySnapshot(key: string): KeySnap {
  const comments = snap.commentsByKey[key] ?? (EMPTY_COMMENTS as DocComment[]);
  const focusId = snap.focusId != null && commentKeyIndex.get(snap.focusId) === key ? snap.focusId : null;
  const showResolved = snap.showResolvedByKey[key] ?? false;
  const loadError = snap.loadErrorByKey[key];
  const cached = keySnapCache.get(key);
  if (cached && cached.comments === comments && cached.focusId === focusId && cached.showResolved === showResolved
      && cached.loadError === loadError) {
    return cached;
  }
  const next: KeySnap = { comments, focusId, showResolved, loadError };
  keySnapCache.set(key, next);
  return next;
}

// Drop a key with no subscribers and no comments, or the maps grow with every file opened.
function pruneKeyIfUnused(key: string): void {
  if ((refsByKey.get(key) ?? 0) > 0) return;
  if ((snap.commentsByKey[key]?.length ?? 0) > 0) return;
  keySnapCache.delete(key);
  keyGeneration.delete(key);
  setLoadError(key, undefined);
  if (!(key in snap.commentsByKey) && !(key in snap.showResolvedByKey)) return;
  const nextComments = { ...snap.commentsByKey };
  delete nextComments[key];
  const nextShow = { ...snap.showResolvedByKey };
  delete nextShow[key];
  publish({ commentsByKey: nextComments, showResolvedByKey: nextShow });
}

// ── Hydration + watch, refcounted per key ─────────────────────────────────
// list() when a key gains its first viewer; one watch while any viewer is mounted.
const refsByKey = new Map<string, number>();
let changedUnsub: (() => void) | null = null;

/** De-dupe by id, last wins: a refresh during an in-flight add can leave two copies of one
 *  comment for a moment. */
function dedupeById(comments: DocComment[]): DocComment[] {
  const byId = new Map<string, DocComment>();
  for (const c of comments) byId.set(c.id, c);
  return [...byId.values()];
}

/** Bumped when server truth lands for a key, so a failed mutation does not roll back over
 *  newer data. */
const keyGeneration = new Map<string, number>();
function bumpGeneration(key: string): void {
  keyGeneration.set(key, (keyGeneration.get(key) ?? 0) + 1);
}
function currentGeneration(key: string): number {
  return keyGeneration.get(key) ?? 0;
}

// ── Replies in flight ─────────────────────────────────────────────────────
// A push replaces the parent's whole `replies` array, so an optimistic reply would vanish if
// one landed before `docComments:reply` answered. Tracked here, keyed by parent id.
interface InFlightReply {
  /** The optimistic id, not the eventual persisted one. */
  localId: string;
  author: CommentAuthor;
  text: string;
  /** Identical replies can only be paired with server copies by order. */
  issuedAt: number;
}
const inFlightRepliesByParent = new Map<string, InFlightReply[]>();

function trackInFlightReply(parentId: string, localId: string, author: CommentAuthor, text: string, issuedAt: number): void {
  const list = inFlightRepliesByParent.get(parentId) ?? [];
  list.push({ localId, author, text, issuedAt });
  inFlightRepliesByParent.set(parentId, list);
}

/** Called as soon as the reply's own response resolves, success or failure. */
function dropInFlightReply(parentId: string, localId: string): void {
  const list = inFlightRepliesByParent.get(parentId);
  if (!list) return;
  const next = list.filter((r) => r.localId !== localId);
  if (next.length) inFlightRepliesByParent.set(parentId, next);
  else inFlightRepliesByParent.delete(parentId);
}

/** Still an optimistic placeholder: nothing on the server to edit or delete yet. */
function isReplyLocalOnly(parentId: string, replyId: string): boolean {
  return (inFlightRepliesByParent.get(parentId) ?? []).some((r) => r.localId === replyId);
}

/** Keeps the tracked text in step with a local edit, since reconciling matches on it. */
function updateInFlightReplyText(parentId: string, localId: string, text: string): void {
  const entry = (inFlightRepliesByParent.get(parentId) ?? []).find((r) => r.localId === localId);
  if (entry) entry.text = text;
}

/** Swaps the persisted reply into the placeholder. If a concurrent list() already brought
 *  it in, drops the placeholder instead: renaming would duplicate the id. */
function reconcileReplyId(parentId: string, localId: string, realReply: CommentReply): void {
  const key = commentKeyIndex.get(parentId);
  if (!key) return;
  const arr = snap.commentsByKey[key];
  if (!arr) return;
  const parent = arr.find((c) => c.id === parentId);
  if (!parent) return;
  const alreadyLanded = parent.replies.some((r) => r.id === realReply.id);
  const nextReplies = alreadyLanded
    ? parent.replies.filter((r) => r.id !== localId)
    : parent.replies.map((r) => (r.id === localId ? { ...realReply } : r));
  publishKey(key, arr.map((c) => (c.id === parentId ? { ...c, replies: nextReplies } : c)));
}

/** Re-appends in-flight replies to a fresh server comment unless it already has them. A
 *  reply has no client token, so match on author+text; identical ones pair by order
 *  (issuedAt vs createdAt), and the unpaired stay in flight. */
function reconcileInFlightRepliesForComment(fresh: DocComment): DocComment {
  const inFlight = inFlightRepliesByParent.get(fresh.id);
  if (!inFlight || inFlight.length === 0) return fresh;
  const groups = new Map<string, InFlightReply[]>();
  for (const r of inFlight) {
    const gkey = `${r.author}\u0000${r.text}`;
    const arr = groups.get(gkey);
    if (arr) arr.push(r);
    else groups.set(gkey, [r]);
  }
  const consumedFreshIds = new Set<string>();
  const stillPending: InFlightReply[] = [];
  for (const [gkey, group] of groups) {
    const sep = gkey.indexOf('\u0000');
    const author = gkey.slice(0, sep) as CommentAuthor;
    const text = gkey.slice(sep + 1);
    const matches = fresh.replies
      .filter((r) => !consumedFreshIds.has(r.id) && r.author === author && r.text === text)
      .sort((a, b) => a.createdAt - b.createdAt);
    const ordered = [...group].sort((a, b) => a.issuedAt - b.issuedAt);
    for (let i = 0; i < ordered.length; i++) {
      if (i < matches.length) consumedFreshIds.add(matches[i].id);
      else stillPending.push(ordered[i]);
    }
  }
  if (stillPending.length === 0) return fresh;
  const appended: CommentReply[] = stillPending.map((r) => ({ id: r.localId, author: r.author, text: r.text, createdAt: r.issuedAt }));
  return { ...fresh, replies: [...fresh.replies, ...appended] };
}

/** Replaces a key's comments with the server's, keeping unpersisted drafts, live per-comment
 *  errors (client-only) and replies still in flight. */
function mergeServerComments(key: string, serverComments: PersistedComment[]): void {
  const fresh = serverComments.map(fromPersisted).map(reconcileInFlightRepliesForComment);
  for (const c of fresh) commentKeyIndex.set(c.id, key);
  const existing = snap.commentsByKey[key] ?? [];
  const keptLocal = existing.filter((c) => pendingLocalIds.has(c.id));
  const errorsById = new Map(existing.filter((c) => c.error).map((c) => [c.id, c.error]));
  const freshWithErrors = errorsById.size
    ? fresh.map((c) => (errorsById.has(c.id) ? { ...c, error: errorsById.get(c.id) } : c))
    : fresh;
  bumpGeneration(key);
  publishKey(key, dedupeById([...keptLocal, ...freshWithErrors]));
}

function setLoadError(key: string, message: string | undefined): void {
  if (snap.loadErrorByKey[key] === message) return;
  publish({ loadErrorByKey: { ...snap.loadErrorByKey, [key]: message } });
}

async function hydrate(path: string, projectRoot: string | undefined): Promise<void> {
  const ipc = getIpc();
  if (!ipc) return;
  const key = keyFor(path, projectRoot);
  let thrown: unknown;
  const res: any = await ipc.list(path, projectRoot).catch((e: any) => { thrown = e ?? true; return { ok: false, error: e?.message }; });
  if (res && res.ok && Array.isArray(res.comments)) {
    setLoadError(key, undefined);
    mergeServerComments(key, res.comments as PersistedComment[]);
  } else if (res?.ok === false && !isUnsupportedHere(thrown)) {
    setLoadError(key, describeError(res, 'This file’s comments couldn’t be loaded.'));
  }
}

function ensureChangedListener(): void {
  if (changedUnsub) return;
  const ipc = getIpc();
  if (!ipc) return;
  changedUnsub = ipc.onChanged((evt) => {
    const key = keyFor(evt.path, evt.projectRoot);
    if (!refsByKey.has(key)) return; // nobody is looking at this (project, file)
    void hydrate(evt.path, evt.projectRoot);
  });
}

/** `useDocComments` calls this only while on screen: a hidden kept-alive ChatView must not
 *  keep a watch running. Coming back re-subscribes and re-lists. */
function subscribeKey(path: string, projectRoot: string | undefined): () => void {
  const key = keyFor(path, projectRoot);
  const n = (refsByKey.get(key) ?? 0) + 1;
  refsByKey.set(key, n);
  ensureChangedListener();
  const ipc = getIpc();
  if (n === 1) {
    void hydrate(path, projectRoot);
    void ipc?.watch(path, projectRoot).catch(() => {});
  }
  return () => {
    const remaining = (refsByKey.get(key) ?? 1) - 1;
    if (remaining <= 0) {
      refsByKey.delete(key);
      void ipc?.unwatch(path, projectRoot).catch(() => {});
      // Last viewer gone with an unsent draft: commit it if it has text (discarding it
      // would lose what was typed), else discard.
      for (const c of snap.commentsByKey[key] ?? []) {
        if (!pendingLocalIds.has(c.id)) continue;
        if (c.text.trim()) commitDraft(c.id);
        else removeComment(c.id);
      }
      pruneKeyIfUnused(key);
    } else {
      refsByKey.set(key, remaining);
    }
  };
}

// ── Mutations ────────────────────────────────────────────────────────────

let idCounter = 0;
function nextLocalSuffix(): string {
  idCounter += 1;
  return `${Date.now().toString(36)}-${idCounter}`;
}

/** Ids not yet confirmed by `docComments:add`. A refresh keeps their local text, and no
 *  id-addressed mutation is sent for them. */
const pendingLocalIds = new Set<string>();
// Ids whose add is in flight: a second commit would get 'duplicate-id' from main and show a
// false error on a saved comment.
const addsInFlight = new Set<string>();

/** A draft is persisted only by an explicit commit, never by typing: there is no
 *  edit-after-add for a draft, so a mid-typing add saves a truncated prefix that the next
 *  refresh then puts on screen. */
function commitDraft(id: string): void {
  if (!pendingLocalIds.has(id)) return;
  const c = findComment(id);
  if (!c || !c.text.trim()) return;
  persistNewComment(id);
}

function findComment(id: string): DocComment | undefined {
  const key = commentKeyIndex.get(id);
  if (!key) return undefined;
  return snap.commentsByKey[key]?.find((c) => c.id === id);
}

/** Updates one comment and publishes only its key. */
function updateComment(id: string, updater: (c: DocComment) => DocComment): DocComment | undefined {
  const key = commentKeyIndex.get(id);
  if (!key) return undefined;
  const arr = snap.commentsByKey[key];
  if (!arr) return undefined;
  const before = arr.find((c) => c.id === id);
  if (!before) return undefined;
  publishKey(key, arr.map((c) => (c.id === id ? updater(c) : c)));
  return before;
}

function rollback(id: string, previous: DocComment): void {
  updateComment(id, () => previous);
}

/** Like `updateComment` for one reply. Returns the PARENT as it was before, for rollback. */
function updateReply(commentId: string, replyId: string, updater: (r: CommentReply) => CommentReply): DocComment | undefined {
  const key = commentKeyIndex.get(commentId);
  if (!key) return undefined;
  const arr = snap.commentsByKey[key];
  if (!arr) return undefined;
  const before = arr.find((c) => c.id === commentId);
  if (!before || !before.replies.some((r) => r.id === replyId)) return undefined;
  publishKey(key, arr.map((c) => (c.id === commentId ? { ...c, replies: c.replies.map((r) => (r.id === replyId ? updater(r) : r)) } : c)));
  return before;
}

/** Sets or clears (null) the inline error; no-op if the comment is gone. */
function setCommentError(id: string, message: string, onRetry: () => void): void {
  updateComment(id, (c) => ({ ...c, error: { message, onRetry } }));
}
function clearCommentError(id: string): void {
  updateComment(id, (c) => (c.error ? { ...c, error: undefined } : c));
}

export function addComment(
  path: string,
  quote: string,
  sourceLabel: string,
  opts?: {
    startLine?: number; endLine?: number; cell?: string; sheet?: string; author?: CommentAuthor;
    prefix?: string; suffix?: string; occurrence?: number;
    projectRoot?: string;
  },
): string {
  // Minted here and sent with the add, so the optimistic id is the persisted id.
  const id = `c-${newId()}`;
  const author = opts?.author ?? 'user';
  const comment: DocComment = {
    id,
    path,
    quote,
    sourceLabel,
    startLine: opts?.startLine,
    endLine: opts?.endLine,
    cell: opts?.cell,
    sheet: opts?.sheet,
    text: '',
    author,
    createdAt: Date.now(),
    replies: [],
    resolved: false,
    resolvedBy: null,
    resolvedAt: null,
    selectorPrefix: opts?.prefix,
    selectorSuffix: opts?.suffix,
    selectorOccurrence: opts?.occurrence,
  };
  const key = keyFor(path, opts?.projectRoot);
  pendingLocalIds.add(id);
  commentKeyIndex.set(id, key);
  // Append: insertion order is the margin's tie-break.
  publish({
    commentsByKey: { ...snap.commentsByKey, [key]: [...(snap.commentsByKey[key] ?? []), comment] },
    focusId: id,
  });
  return id;
}

function persistNewComment(id: string): void {
  const comment = findComment(id);
  if (!comment || !comment.text.trim()) return;
  if (addsInFlight.has(id)) return;
  const ipc = getIpc();
  if (!ipc) return; // no bridge (unit test): stays local-only
  const path = comment.path;
  const key = commentKeyIndex.get(id)!;
  const projectRoot = projectRootOfKey(key);
  const selector = selectorFor(comment.quote, {
    startLine: comment.startLine, endLine: comment.endLine, cell: comment.cell, sheet: comment.sheet,
    prefix: comment.selectorPrefix, suffix: comment.selectorSuffix, occurrence: comment.selectorOccurrence,
  });
  const sentText = comment.text;
  addsInFlight.add(id);
  void callMutation(() => ipc.add(path, selector, comment.text, comment.author, projectRoot, id)).then((res) => {
    addsInFlight.delete(id);
    if (res.ok) {
      pendingLocalIds.delete(id);
      // `res.text` is what reached disk (docx/xlsx strip characters); apply it only if the
      // draft has not moved on since it was sent.
      const textChanged = res.text !== undefined && res.text !== sentText;
      // Sidecar files keep our id; .docx/.xlsx mint their own.
      if (res.id && res.id !== id) {
        commentKeyIndex.delete(id);
        commentKeyIndex.set(res.id, key);
        const arr = snap.commentsByKey[key] ?? [];
        // A concurrent list() may already hold `res.id`: drop the placeholder then, or
        // two entries share one id (duplicate-key crash).
        const alreadyLanded = arr.some((c) => c.id === res.id);
        const nextArr = alreadyLanded
          ? arr.filter((c) => c.id !== id)
          : arr.map((c) => (c.id === id ? { ...c, id: res.id!, ...(textChanged && c.text === sentText ? { text: res.text! } : {}) } : c));
        publish({
          commentsByKey: { ...snap.commentsByKey, [key]: dedupeById(nextArr) },
          focusId: snap.focusId === id ? res.id! : snap.focusId,
        });
      } else if (textChanged && findComment(id)?.text === sentText) {
        updateComment(id, (c) => ({ ...c, text: res.text! }));
      }
      return;
    }
    // Keep the draft (still pending, so Retry replays the same call) with the error on it.
    setCommentError(id, describeError(res), () => { clearCommentError(id); persistNewComment(id); });
    // Posting closed its box: bring it back, or the highlight looks saved and is gone after a
    // restart. A newer draft keeps the focus.
    if (snap.focusId === null && commentKeyIndex.has(id)) publish({ focusId: id });
  });
}

// Not exported (knip): callers reach these through useDocComments().
//
// Typing only changes local state; see commitDraft.
function setCommentText(id: string, text: string): void {
  updateComment(id, (c) => ({ ...c, text }));
  if (pendingLocalIds.has(id) && text.trim()) {
    clearCommentError(id);
  }
}

function addReply(id: string, author: CommentAuthor, text: string): void {
  if (!text.trim()) return;
  const trimmed = text.trim();
  const replyId = `r-${nextLocalSuffix()}`;
  const issuedAt = Date.now();
  const reply: CommentReply = { id: replyId, author, text: trimmed, createdAt: issuedAt };
  const before = updateComment(id, (c) => ({ ...c, replies: [...c.replies, reply] }));
  if (!before) return;
  const ipc = getIpc();
  if (!ipc || pendingLocalIds.has(id)) return; // unpersisted draft: nothing to reply to yet
  const key = commentKeyIndex.get(id)!;
  const projectRoot = projectRootOfKey(key);
  const gen = currentGeneration(key);
  // Tracked so a push landing before the response keeps this reply.
  trackInFlightReply(id, replyId, author, trimmed, issuedAt);
  void callMutation(() => ipc.reply(before.path, id, trimmed, author, projectRoot)).then((res) => {
    dropInFlightReply(id, replyId);
    if (res.ok) {
      if (res.reply) reconcileReplyId(id, replyId, res.reply);
      return;
    }
    // If newer server data landed meanwhile, re-list; rolling back would undo it.
    if (currentGeneration(key) !== gen) void hydrate(before.path, projectRoot);
    else rollback(id, before);
    setCommentError(id, describeError(res), () => addReply(id, author, text));
  });
}

// Exported for tests.
export function resolveComment(id: string, by: CommentAuthor): void {
  const before = updateComment(id, (c) => ({ ...c, resolved: true, resolvedBy: by, resolvedAt: Date.now() }));
  if (!before) return;
  const ipc = getIpc();
  if (!ipc || pendingLocalIds.has(id)) return;
  const key = commentKeyIndex.get(id)!;
  const projectRoot = projectRootOfKey(key);
  const gen = currentGeneration(key);
  void callMutation(() => ipc.resolve(before.path, id, by, projectRoot)).then((res) => {
    if (res.ok) return;
    if (currentGeneration(key) !== gen) void hydrate(before.path, projectRoot);
    else rollback(id, before);
    setCommentError(id, describeError(res), () => resolveComment(id, by));
  });
}

/** The only writer of `DocComment.status`, called by the anchoring hooks; client-side only.
 *  The unchanged-value guard matters: `updateComment` always republishes, so without it
 *  every anchoring pass would re-render the file's comments and loop. */
export function setCommentStatus(id: string, status: 'anchored' | 'detached' | 'unchecked'): void {
  const current = findComment(id);
  if (!current || current.status === status) return;
  updateComment(id, (c) => ({ ...c, status }));
}

/** The anchoring effects key on this string, not the array: typing republishes the array
 *  per keystroke. Covers every field anchoring reads, plus `resolved` (mark class). */
export function anchorSignature(comments: DocComment[]): string {
  return comments
    .map((c) => [
      c.id,
      c.quote,
      c.selectorPrefix ?? '',
      c.selectorSuffix ?? '',
      c.selectorOccurrence ?? '',
      c.cell ?? '',
      c.sheet ?? '',
      c.resolved ? '1' : '0',
    ].join('\u0001'))
    .join('\u0002');
}

function reopenComment(id: string): void {
  // This path is always the person; the assistant reopens through its own tool.
  const before = updateComment(id, (c) => ({ ...c, resolved: false, resolvedBy: null, resolvedAt: null }));
  if (!before) return;
  const ipc = getIpc();
  if (!ipc || pendingLocalIds.has(id)) return;
  const key = commentKeyIndex.get(id)!;
  const projectRoot = projectRootOfKey(key);
  const gen = currentGeneration(key);
  void callMutation(() => ipc.reopen(before.path, id, 'user', projectRoot)).then((res) => {
    if (res.ok) return;
    if (currentGeneration(key) !== gen) void hydrate(before.path, projectRoot);
    else rollback(id, before);
    setCommentError(id, describeError(res), () => reopenComment(id));
  });
}

/** Discards a never-persisted draft locally, sending no IPC. Real deletion is
 *  `deleteComment`. */
function removeComment(id: string): void {
  pendingLocalIds.delete(id);
  const key = commentKeyIndex.get(id);
  if (!key) return;
  commentKeyIndex.delete(id);
  const arr = snap.commentsByKey[key];
  if (!arr) return;
  publishKey(key, arr.filter((c) => c.id !== id));
  pruneKeyIfUnused(key);
}

/** Anyone's comment can be edited. */
function editComment(id: string, text: string): void {
  const trimmed = text.trim();
  if (!trimmed) return;
  const before = updateComment(id, (c) => ({ ...c, text: trimmed }));
  if (!before) return;
  const ipc = getIpc();
  if (!ipc || pendingLocalIds.has(id)) return; // unpersisted draft
  const key = commentKeyIndex.get(id)!;
  const projectRoot = projectRootOfKey(key);
  const gen = currentGeneration(key);
  void callMutation(() => ipc.edit(before.path, id, trimmed, projectRoot)).then((res) => {
    if (res.ok) return;
    if (currentGeneration(key) !== gen) void hydrate(before.path, projectRoot);
    else rollback(id, before);
    setCommentError(id, describeError(res), () => editComment(id, text));
  });
}

/** Rolls back onto the parent. A reply still in flight is edited locally only. */
function editReply(commentId: string, replyId: string, text: string): void {
  const trimmed = text.trim();
  if (!trimmed) return;
  const before = updateReply(commentId, replyId, (r) => ({ ...r, text: trimmed }));
  if (!before) return;
  if (isReplyLocalOnly(commentId, replyId)) {
    updateInFlightReplyText(commentId, replyId, trimmed);
    return;
  }
  const ipc = getIpc();
  if (!ipc || pendingLocalIds.has(commentId)) return;
  const key = commentKeyIndex.get(commentId)!;
  const projectRoot = projectRootOfKey(key);
  const gen = currentGeneration(key);
  void callMutation(() => ipc.editReply(before.path, commentId, replyId, trimmed, projectRoot)).then((res) => {
    if (res.ok) return;
    if (currentGeneration(key) !== gen) void hydrate(before.path, projectRoot);
    else rollback(commentId, before);
    setCommentError(commentId, describeError(res), () => editReply(commentId, replyId, text));
  });
}

/** Deletes the whole thread. A failure restores the full pre-delete array, so the comment
 *  returns where it was. */
function deleteComment(id: string): void {
  const key = commentKeyIndex.get(id);
  if (!key) return;
  const before = snap.commentsByKey[key];
  if (!before) return;
  const comment = before.find((c) => c.id === id);
  if (!comment) return;
  if (pendingLocalIds.has(id)) { removeComment(id); return; } // unpersisted: nothing server-side
  commentKeyIndex.delete(id);
  publishKey(key, before.filter((c) => c.id !== id));
  const ipc = getIpc();
  if (!ipc) return;
  const projectRoot = projectRootOfKey(key);
  const gen = currentGeneration(key);
  void callMutation(() => ipc.delete(comment.path, id, projectRoot)).then((res) => {
    if (res.ok) { pruneKeyIfUnused(key); return; }
    if (currentGeneration(key) !== gen) { void hydrate(comment.path, projectRoot); return; }
    // Restore the index first: setCommentError and the render look the id up in it.
    commentKeyIndex.set(id, key);
    publishKey(key, before);
    setCommentError(id, describeError(res), () => deleteComment(id));
  });
}

/** A reply still in flight is only dropped locally. */
function deleteReply(commentId: string, replyId: string): void {
  const key = commentKeyIndex.get(commentId);
  if (!key) return;
  const arr = snap.commentsByKey[key];
  if (!arr) return;
  const before = arr.find((c) => c.id === commentId);
  if (!before || !before.replies.some((r) => r.id === replyId)) return;
  const removingLocalOnly = isReplyLocalOnly(commentId, replyId);
  publishKey(key, arr.map((c) => (c.id === commentId ? { ...c, replies: c.replies.filter((r) => r.id !== replyId) } : c)));
  if (removingLocalOnly) { dropInFlightReply(commentId, replyId); return; }
  const ipc = getIpc();
  if (!ipc || pendingLocalIds.has(commentId)) return;
  const projectRoot = projectRootOfKey(key);
  const gen = currentGeneration(key);
  void callMutation(() => ipc.deleteReply(before.path, commentId, replyId, projectRoot)).then((res) => {
    if (res.ok) return;
    if (currentGeneration(key) !== gen) { void hydrate(before.path, projectRoot); return; }
    rollback(commentId, before);
    setCommentError(commentId, describeError(res), () => deleteReply(commentId, replyId));
  });
}

function clearCommentFocus(): void {
  const id = snap.focusId;
  if (id !== null) {
    commitDraft(id);
    publish({ focusId: null });
  }
}

/** For callers with no `projectRoot` (the loose-file partition). */
export function commentsForPath(path: string, projectRoot?: string): DocComment[] {
  return snap.commentsByKey[keyFor(path, projectRoot)] ?? [];
}

function setShowResolved(key: string, value: boolean): void {
  publish({ showResolvedByKey: { ...snap.showResolvedByKey, [key]: value } });
}

export interface DocCommentsApi {
  comments: DocComment[];
  focusId: string | null;
  showResolved: boolean;
  setShowResolved: (value: boolean) => void;
  /** Set when the file's comments could not be read; `reload` asks again. */
  loadError: string | undefined;
  reload: () => void;
  addComment: (
    quote: string,
    sourceLabel: string,
    opts?: { startLine?: number; endLine?: number; cell?: string; sheet?: string; prefix?: string; suffix?: string; occurrence?: number },
  ) => string;
  setCommentText: typeof setCommentText;
  /** For the panel's inline draft; NewCommentPopover gets here via `clearFocus`. */
  commitDraft: typeof commitDraft;
  addReply: typeof addReply;
  resolveComment: typeof resolveComment;
  reopenComment: typeof reopenComment;
  removeComment: typeof removeComment;
  editComment: typeof editComment;
  editReply: typeof editReply;
  deleteComment: typeof deleteComment;
  deleteReply: typeof deleteReply;
  clearFocus: typeof clearCommentFocus;
}

/** One (project, path) slice of the store. */
export function useDocComments(path: string, projectRoot?: string): DocCommentsApi {
  const key = keyFor(path, projectRoot);
  const s = useSyncExternalStore(subscribe, () => getKeySnapshot(key));
  // Hidden-but-mounted viewers release the watch. True outside ChatView.
  const onScreen = useOnScreen();

  useEffect(() => {
    if (!onScreen) return undefined;
    return subscribeKey(path, projectRoot);
  }, [path, projectRoot, onScreen]);

  return {
    comments: s.comments,
    focusId: s.focusId,
    showResolved: s.showResolved,
    setShowResolved: (value) => setShowResolved(key, value),
    loadError: s.loadError,
    reload: () => { void hydrate(path, projectRoot); },
    addComment: (quote, sourceLabel, opts) => addComment(path, quote, sourceLabel, { ...opts, projectRoot }),
    setCommentText,
    commitDraft,
    addReply,
    resolveComment,
    reopenComment,
    removeComment,
    editComment,
    editReply,
    deleteComment,
    deleteReply,
    clearFocus: clearCommentFocus,
  };
}

/** Test-only: resets the module singleton. */
export function __resetDocCommentsStoreForTest(): void {
  pendingLocalIds.clear();
  addsInFlight.clear();
  commentKeyIndex.clear();
  keySnapCache.clear();
  keyGeneration.clear();
  refsByKey.clear();
  inFlightRepliesByParent.clear();
  changedUnsub?.();
  changedUnsub = null;
  snap = emptySnap();
}
