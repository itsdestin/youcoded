// Store for comments on plain files: one JSON sidecar per file under the project's
// `.youcoded/comments/`, or in ~/.youcoded/loose-file-comments/ for a file outside every project.
// Every mutation goes through mutateFileUnderLock, because the dev and installed apps share these.
// Electron-free. The Claude Code MCP script writes the same files, so its behaviour must match.
import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { randomUUID, createHash } from 'crypto';
import { mutateFileUnderLock } from '../artifacts/cas-write';
import { log } from '../logger';
import { authorizeBytesRead } from '../artifacts/read-service';
import { nativeFormatFor, type NativeFormat } from './native-format';
import type {
  CommentAuthor,
  CommentReply,
  CommentSelector,
  CommentsSidecarFile,
  PersistedComment,
} from '../../shared/doc-comments-types';

const SIDECAR_DIR = ['.youcoded', 'comments'];
const FALLBACK_DIR = ['.youcoded', 'loose-file-comments'];

// never authorize a path a read would refuse.
type DocCommentsError =
  | 'path-outside-project'
  | 'lock-timeout'
  | 'comment-not-found'
  | 'sidecar-corrupt'
  | 'path-not-absolute'
  | 'invalid-id'
  | 'duplicate-id'
  | 'path-not-tracked';

/** A typed error the caller surfaces; never a clamp or a throw. */
export type Refusal = { ok: false; error: DocCommentsError };

/**
 * Realpath of `targetAbs`, following symlinks; a not-yet-existing tail is re-joined onto the nearest
 * existing ancestor's realpath, so `../../x` cannot dodge containment by not existing. Null (callers
 * refuse) when nothing resolves or the walk exceeds the cap: the path is model-controlled.
 */
const MAX_WALKUP_DEPTH = 200;

// ENAMETOOLONG walks up too: macOS reports it for an over-long path before ENOENT.
const WALK_UP_CODES = new Set(['ENOENT', 'ENOTDIR', 'ENAMETOOLONG']);

async function realpathWithNonexistentTail(targetAbs: string): Promise<string | null> {
  try {
    return await fs.realpath(targetAbs);
  } catch (e: any) {
    if (!WALK_UP_CODES.has(e.code)) throw e;
  }
  const segments: string[] = [];
  let dir = targetAbs;
  for (let depth = 0; depth < MAX_WALKUP_DEPTH; depth++) {
    const parent = path.dirname(dir);
    if (parent === dir) return null; // hit the filesystem root; nothing exists
    segments.unshift(path.basename(dir));
    try {
      const realParent = await fs.realpath(parent);
      return path.join(realParent, ...segments);
    } catch (e: any) {
      if (!WALK_UP_CODES.has(e.code)) throw e;
      dir = parent;
    }
  }
  return null; // exceeded the cap — refuse rather than keep walking
}

/**
 * Security: realpaths the FULL joined path, not just the root, so a symlink inside the project
 * (`notes.md` -> `~/.ssh/config`) cannot dodge containment. Returns the resolved path: the sidecar
 * suffix must come from it, never from the unresolved one.
 */
async function checkContainment(realProjectRoot: string, abs: string): Promise<string | null> {
  const realAbs = await realpathWithNonexistentTail(abs);
  if (realAbs === null) return null;
  const withSep = realProjectRoot.endsWith(path.sep) ? realProjectRoot : realProjectRoot + path.sep;
  return realAbs === realProjectRoot || realAbs.startsWith(withSep) ? realAbs : null;
}

interface Located {
  sidecarPath: string;
  // The watcher subscribes the whole comments folder, so it needs the root too.
  realProjectRoot: string;
  // Word/Excel comments live inside the file, so those callers need the source path.
  sourceAbsolutePath: string;
}

/**
 * Sidecar location for a file inside a project; refuses a `filePath` resolving outside it. The suffix
 * comes from the resolved target: an unresolved path with `..` in it that passes containment through
 * a symlink would put the sidecar outside `.youcoded/comments`. The sidecar itself is never
 * realpathed (it does not exist before the first comment).
 */
async function locateInProject(projectRoot: string, filePath: string): Promise<Located | { ok: false; error: 'path-outside-project' }> {
  let realProjectRoot: string;
  try {
    realProjectRoot = await fs.realpath(projectRoot);
  } catch {
    return { ok: false, error: 'path-outside-project' };
  }
  const abs = path.resolve(realProjectRoot, filePath);
  const realAbs = await checkContainment(realProjectRoot, abs);
  if (realAbs === null) {
    return { ok: false, error: 'path-outside-project' };
  }
  const rel = path.relative(realProjectRoot, realAbs);
  const sidecarPath = path.join(realProjectRoot, ...SIDECAR_DIR, `${rel}.json`);
  return { sidecarPath, realProjectRoot, sourceAbsolutePath: realAbs };
}

/** Where a file's comments are kept under `dir`, one of the folders above it. */
function sidecarUnder(dir: string, realAbs: string): string {
  return path.join(dir, ...SIDECAR_DIR, `${path.relative(dir, realAbs)}.json`);
}

function looseSidecar(resolved: string): string {
  const hash = createHash('sha256').update(resolved).digest('hex');
  return path.join(os.homedir(), ...FALLBACK_DIR, `${hash}.json`);
}

/**
 * A file with no project: a per-machine, never-synced store keyed by a hash of its resolved path (a
 * moved file loses its comments). A relative path is refused, since it would resolve against this
 * process's cwd.
 */
async function locateFallback(absoluteFilePath: string): Promise<{ ok: true; sidecarPath: string } | Refusal> {
  if (!path.isAbsolute(absoluteFilePath)) {
    return { ok: false, error: 'path-not-absolute' };
  }
  const abs = path.resolve(absoluteFilePath);
  const resolved = (await realpathWithNonexistentTail(abs)) ?? abs;
  return { ok: true, sidecarPath: looseSidecar(resolved) };
}

async function resolveSidecarPath(args: {
  path: string;
  projectRoot?: string;
}): Promise<{ ok: true; sidecarPath: string } | Refusal> {
  if (args.projectRoot) {
    const located = await locateInProject(args.projectRoot, args.path);
    if ('error' in located) return located;
    return { ok: true, sidecarPath: located.sidecarPath };
  }
  return locateFallback(args.path);
}

function emptySidecar(): CommentsSidecarFile {
  return { version: 1, comments: [] };
}

/** A corrupt or newer-version sidecar is a typed refusal: never a throw, never treated as empty
 *  (the next write would discard its history). */
function parseSidecar(onDisk: string | null): { ok: true; file: CommentsSidecarFile } | Refusal {
  if (onDisk === null) return { ok: true, file: emptySidecar() };
  let parsed: unknown;
  try {
    parsed = JSON.parse(onDisk);
  } catch {
    return { ok: false, error: 'sidecar-corrupt' };
  }
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    (parsed as { version?: unknown }).version !== 1 ||
    !Array.isArray((parsed as { comments?: unknown }).comments)
  ) {
    return { ok: false, error: 'sidecar-corrupt' };
  }
  return { ok: true, file: parsed as CommentsSidecarFile };
}

// Reads

/** Nothing to lock for a read. A missing sidecar (no comments) is an empty list, not an error. */
export async function listComments(args: {
  path: string;
  projectRoot?: string;
}): Promise<{ ok: true; comments: PersistedComment[] } | Refusal> {
  const resolved = await resolveSidecarPath(args);
  if (!resolved.ok) return resolved;
  let raw: string;
  try {
    raw = await fs.readFile(resolved.sidecarPath, 'utf8');
  } catch (e: any) {
    if (e.code === 'ENOENT') return { ok: true, comments: [] };
    throw e;
  }
  const parsed = parseSidecar(raw);
  if (!parsed.ok) return parsed;
  return { ok: true, comments: parsed.file.comments };
}

// Mutations: read-modify-write entirely inside the lock.

/** Runs `apply` on the current sidecar inside the lock. `apply` returning 'not-found' writes nothing
 *  (the lock still leaves an empty comments folder behind). */
async function mutateSidecar<Extra extends Record<string, unknown>>(
  sidecarPath: string,
  apply: (file: CommentsSidecarFile) => { file: CommentsSidecarFile; extra: Extra } | 'not-found' | Refusal
): Promise<({ ok: true } & Extra) | Refusal> {
  // A wrapper object: TypeScript would narrow a `let` assigned inside the callback to `null`.
  const box: { outcome: (({ ok: true } & Extra) | Refusal) | null } = { outcome: null };
  const acquired = await mutateFileUnderLock(sidecarPath, (onDisk) => {
    // Unparsable refuses here too: an empty file would discard what could not be read.
    const parsed = parseSidecar(onDisk);
    if (!parsed.ok) {
      box.outcome = parsed;
      return null;
    }
    const applied = apply(parsed.file);
    if (applied === 'not-found') {
      box.outcome = { ok: false, error: 'comment-not-found' };
      return null;
    }
    // `apply` can refuse outright (duplicate id). Narrowed on `file`, which no Refusal has.
    if (!('file' in applied)) {
      box.outcome = applied;
      return null;
    }
    box.outcome = { ok: true, ...applied.extra };
    return JSON.stringify(applied.file);
  });
  if (!acquired) return { ok: false, error: 'lock-timeout' };
  if (box.outcome === null) {
    // Unreachable: the only skip is the lock timeout handled above. Throw if that ever changes.
    throw new Error('doc-comments-store: mutateFileUnderLock resolved without invoking its mutate callback');
  }
  return box.outcome;
}

function findComment(file: CommentsSidecarFile, id: string): PersistedComment | undefined {
  return file.comments.find((c) => c.id === id);
}

function replaceComment(file: CommentsSidecarFile, id: string, next: PersistedComment): CommentsSidecarFile {
  return { ...file, comments: file.comments.map((c) => (c.id === id ? next : c)) };
}

/** Loose enough for any UUID, strict enough to refuse a `w-`/`x-` id sent to the wrong channel. */
const COMMENT_ID_RE = /^c-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function addComment(args: {
  path: string;
  projectRoot?: string;
  selector: CommentSelector;
  text: string;
  author: CommentAuthor;
  /** Minted by the renderer so its optimistic id is the stored one; minted here when omitted. */
  id?: string;
}): Promise<{ ok: true; id: string } | Refusal> {
  const resolved = await resolveSidecarPath(args);
  if (!resolved.ok) return resolved;
  if (args.id !== undefined && !COMMENT_ID_RE.test(args.id)) {
    return { ok: false, error: 'invalid-id' };
  }
  // A UUID, never a counter, which would collide across processes and reloads.
  const id = args.id ?? `c-${randomUUID()}`;
  const comment: PersistedComment = {
    id,
    path: args.path,
    selector: args.selector,
    text: args.text,
    author: args.author,
    createdAt: Date.now(),
    replies: [],
    resolved: false,
    history: [],
  };
  // Explicit type argument: the refusal branch below breaks inference.
  return mutateSidecar<{ id: string }>(resolved.sidecarPath, (file) => {
    // Never overwrite on a colliding caller-supplied id; checked inside the lock.
    if (args.id !== undefined && findComment(file, args.id)) {
      return { ok: false, error: 'duplicate-id' };
    }
    return { file: { ...file, comments: [...file.comments, comment] }, extra: { id } };
  });
}

/** Highest reply number + 1, never the count + 1: after a middle delete the count reissues an id.
 *  The count is a floor for foreign-shaped ids. Mirrored in the MCP script and the workbench mock. */
function nextReplyId(comment: { id: string; replies: { id: string }[] }): string {
  const prefix = `${comment.id}-r`;
  let max = 0;
  for (const r of comment.replies) {
    if (!r.id.startsWith(prefix)) continue;
    const n = Number.parseInt(r.id.slice(prefix.length), 10);
    if (n > max) max = n;
  }
  return `${prefix}${Math.max(max, comment.replies.length) + 1}`;
}

export async function replyToComment(args: {
  path: string;
  projectRoot?: string;
  id: string;
  text: string;
  author: CommentAuthor;
}): Promise<{ ok: true; reply: CommentReply } | Refusal> {
  const resolved = await resolveSidecarPath(args);
  if (!resolved.ok) return resolved;
  return mutateSidecar<{ reply: CommentReply }>(resolved.sidecarPath, (file) => {
    const comment = findComment(file, args.id);
    if (!comment) return 'not-found';
    const replyId = nextReplyId(comment);
    const reply: CommentReply = { id: replyId, author: args.author, text: args.text, createdAt: Date.now() };
    const next: PersistedComment = {
      ...comment,
      replies: [...comment.replies, reply],
    };
    return { file: replaceComment(file, args.id, next), extra: { reply } };
  });
}

export async function resolveComment(args: {
  path: string;
  projectRoot?: string;
  id: string;
  by: CommentAuthor;
}): Promise<{ ok: true } | Refusal> {
  const resolved = await resolveSidecarPath(args);
  if (!resolved.ok) return resolved;
  return mutateSidecar(resolved.sidecarPath, (file) => {
    const comment = findComment(file, args.id);
    if (!comment) return 'not-found';
    const next: PersistedComment = {
      ...comment,
      resolved: true,
      // The full history is kept, so the assistant's decisions stay readable later.
      history: [...comment.history, { by: args.by, at: Date.now(), action: 'resolved' }],
    };
    return { file: replaceComment(file, args.id, next), extra: {} };
  });
}

export async function reopenComment(args: {
  path: string;
  projectRoot?: string;
  id: string;
  by: CommentAuthor;
}): Promise<{ ok: true } | Refusal> {
  const resolved = await resolveSidecarPath(args);
  if (!resolved.ok) return resolved;
  return mutateSidecar(resolved.sidecarPath, (file) => {
    const comment = findComment(file, args.id);
    if (!comment) return 'not-found';
    const next: PersistedComment = {
      ...comment,
      resolved: false,
      history: [...comment.history, { by: args.by, at: Date.now(), action: 'reopened' }],
    };
    return { file: replaceComment(file, args.id, next), extra: {} };
  });
}

/** Anyone may edit or delete anyone's comment; no "edited" marker or history is kept. */
export async function editComment(args: {
  path: string;
  projectRoot?: string;
  id: string;
  text: string;
}): Promise<{ ok: true } | Refusal> {
  const resolved = await resolveSidecarPath(args);
  if (!resolved.ok) return resolved;
  return mutateSidecar(resolved.sidecarPath, (file) => {
    const comment = findComment(file, args.id);
    if (!comment) return 'not-found';
    const next: PersistedComment = { ...comment, text: args.text };
    return { file: replaceComment(file, args.id, next), extra: {} };
  });
}

/** Removes the whole thread, replies included. */
export async function deleteComment(args: {
  path: string;
  projectRoot?: string;
  id: string;
}): Promise<{ ok: true } | Refusal> {
  const resolved = await resolveSidecarPath(args);
  if (!resolved.ok) return resolved;
  return mutateSidecar(resolved.sidecarPath, (file) => {
    const comment = findComment(file, args.id);
    if (!comment) return 'not-found';
    return { file: { ...file, comments: file.comments.filter((c) => c.id !== args.id) }, extra: {} };
  });
}

/** Returns the edited reply so the renderer can confirm its optimistic edit. */
export async function editReply(args: {
  path: string;
  projectRoot?: string;
  id: string;
  replyId: string;
  text: string;
}): Promise<{ ok: true; reply: CommentReply } | Refusal> {
  const resolved = await resolveSidecarPath(args);
  if (!resolved.ok) return resolved;
  return mutateSidecar<{ reply: CommentReply }>(resolved.sidecarPath, (file) => {
    const comment = findComment(file, args.id);
    if (!comment) return 'not-found';
    const idx = comment.replies.findIndex((r) => r.id === args.replyId);
    if (idx === -1) return 'not-found';
    const reply: CommentReply = { ...comment.replies[idx], text: args.text };
    const replies = comment.replies.slice();
    replies[idx] = reply;
    const next: PersistedComment = { ...comment, replies };
    return { file: replaceComment(file, args.id, next), extra: { reply } };
  });
}

export async function deleteReply(args: {
  path: string;
  projectRoot?: string;
  id: string;
  replyId: string;
}): Promise<{ ok: true } | Refusal> {
  const resolved = await resolveSidecarPath(args);
  if (!resolved.ok) return resolved;
  return mutateSidecar(resolved.sidecarPath, (file) => {
    const comment = findComment(file, args.id);
    if (!comment) return 'not-found';
    if (!comment.replies.some((r) => r.id === args.replyId)) return 'not-found';
    const next: PersistedComment = { ...comment, replies: comment.replies.filter((r) => r.id !== args.replyId) };
    return { file: replaceComment(file, args.id, next), extra: {} };
  });
}

/** Replaces the selector wholesale; the store does not judge where it resolves. */
export async function moveComment(args: {
  path: string;
  projectRoot?: string;
  id: string;
  newSelector: CommentSelector;
}): Promise<{ ok: true } | Refusal> {
  const resolved = await resolveSidecarPath(args);
  if (!resolved.ok) return resolved;
  return mutateSidecar(resolved.sidecarPath, (file) => {
    const comment = findComment(file, args.id);
    if (!comment) return 'not-found';
    const next: PersistedComment = { ...comment, selector: args.newSelector };
    return { file: replaceComment(file, args.id, next), extra: {} };
  });
}

// Moving: the store is keyed by path, so a renamed or moved file has to take its comments along.

/** Moves one sidecar, unless there is nothing in it or the destination already has comments of its own. */
async function moveSidecar(from: string, to: string, newPath: (old: string) => string): Promise<boolean> {
  // The same file on a disk that ignores case: the comments are still found where they are.
  if (process.platform !== 'linux' && from.toLowerCase() === to.toLowerCase()) return false;
  // Looked at before locking: a lock creates folders, and most files have no comments.
  if (!(await hasComments(from))) return false;
  let moved = false;
  await mutateFileUnderLock(from, async (raw) => {
    const source = parseSidecar(raw);
    if (!source.ok || source.file.comments.length === 0) return null;
    await mutateFileUnderLock(to, (there) => {
      const target = parseSidecar(there);
      if (!target.ok || target.file.comments.length > 0) return null;
      moved = true;
      return JSON.stringify({ ...source.file, comments: source.file.comments.map((c) => ({ ...c, path: newPath(c.path) })) });
    });
    // Only once the copy is written.
    if (moved) await fs.unlink(from);
    return null;
  });
  return moved;
}

/** True when the sidecar holds comments. */
async function hasComments(sidecarPath: string): Promise<boolean> {
  const raw = await fs.readFile(sidecarPath, 'utf8').catch((e) => { if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return null; throw e; });
  const parsed = parseSidecar(raw);
  return parsed.ok && parsed.file.comments.length > 0;
}

/**
 * After a file was renamed, or moved into the project `intoProject`. Never fails the change that already
 * happened; comments that could not be moved stay where they were.
 */
export async function moveFileComments(args: { from: string; to: string; intoProject?: string }): Promise<void> {
  try {
    const real = async (p: string) => (await realpathWithNonexistentTail(path.resolve(p))) ?? path.resolve(p);
    const [from, to] = [await real(args.from), await real(args.to)];
    // Any folder above the file may be the project its comments were made in.
    const above: string[] = [];
    for (let dir = path.dirname(from); ; dir = path.dirname(dir)) {
      above.push(dir);
      if (path.dirname(dir) === dir) break;
    }
    const inProject = (dir: string) => (old: string) => (path.isAbsolute(old) ? args.to : path.relative(dir, to).split(path.sep).join('/'));
    if (args.intoProject) {
      const root = await fs.realpath(args.intoProject);
      const target = sidecarUnder(root, to);
      const relative = () => path.relative(root, to).split(path.sep).join('/');
      for (const dir of above) {
        if (await moveSidecar(sidecarUnder(dir, from), target, inProject(root))) return;
      }
      await moveSidecar(looseSidecar(from), target, relative);
      return;
    }
    // A rename stays in the same folder, so each store keeps its own.
    for (const dir of above) await moveSidecar(sidecarUnder(dir, from), sidecarUnder(dir, to), inProject(dir));
    await moveSidecar(looseSidecar(from), looseSidecar(to), () => args.to);
  } catch (err) {
    log('WARN', 'DocComments', 'could not move the comments with a renamed or moved file', { error: String((err as Error).message) });
  }
}

// Watching: WHERE to watch, from the same location logic reads and writes use.

/** A project watches its whole comments folder (one watcher for many files); the fallback watches one
 *  sidecar. `sourcePath` is the caller's own path, echoed on `docComments:changed`. */
export type CommentsWatchTarget =
  // `projectRoot` rides on the push: two projects can share a relative path.
  | { kind: 'project'; commentsDir: string; projectRoot: string }
  | { kind: 'fallback'; sidecarPath: string; sourcePath: string }
  // A Word/Excel target has no sidecar, so its own bytes are watched instead.
  | { kind: 'document'; absolutePath: string; sourcePath: string; projectRoot: string | undefined };

export async function resolveWatchTarget(args: {
  path: string;
  projectRoot?: string;
  sessionFolders?: readonly string[];
}): Promise<{ ok: true; target: CommentsWatchTarget } | Refusal> {
  // Native first, decided the same way as every other entry point (on the resolved path).
  if (await resolveNativeFormat(args.path, args.projectRoot)) {
    const resolved = await resolveSourceFilePath(args);
    if (!resolved.ok) return resolved;
    // Security: a watch with no projectRoot passes the same gate as a read, or any caller could learn
    // that an arbitrary file exists and when it changes.
    if (!args.projectRoot) {
      const auth = await authorizeBytesRead(resolved.absolutePath, args.sessionFolders);
      if (!auth.ok) return { ok: false, error: 'path-not-tracked' };
    }
    return {
      ok: true,
      target: { kind: 'document', absolutePath: resolved.absolutePath, sourcePath: args.path, projectRoot: args.projectRoot },
    };
  }
  if (args.projectRoot) {
    const located = await locateInProject(args.projectRoot, args.path);
    if ('error' in located) return located;
    return {
      ok: true,
      target: { kind: 'project', commentsDir: path.join(located.realProjectRoot, ...SIDECAR_DIR), projectRoot: located.realProjectRoot },
    };
  }
  const fb = await locateFallback(args.path);
  if (!fb.ok) return fb;
  return { ok: true, target: { kind: 'fallback', sidecarPath: fb.sidecarPath, sourcePath: args.path } };
}

// Word/Excel: the source file's own verified path, by the same containment rules.

export async function resolveSourceFilePath(args: {
  path: string;
  projectRoot?: string;
}): Promise<{ ok: true; absolutePath: string } | Refusal> {
  if (args.projectRoot) {
    const located = await locateInProject(args.projectRoot, args.path);
    if ('error' in located) return located;
    return { ok: true, absolutePath: located.sourceAbsolutePath };
  }
  // No root to resolve a relative path against.
  if (!path.isAbsolute(args.path)) return { ok: false, error: 'path-not-absolute' };
  const abs = path.resolve(args.path);
  const resolved = (await realpathWithNonexistentTail(abs)) ?? abs;
  return { ok: true, absolutePath: resolved };
}

/** Decides Word/Excel from the RESOLVED path, so a `.txt` symlink to a `.docx` is treated as the
 *  document. Returns null if resolving fails: it authorizes nothing, and the caller's own resolve
 *  step produces the refusal. */
export async function resolveNativeFormat(filePath: string, projectRoot?: string): Promise<NativeFormat | null> {
  const resolved = await resolveSourceFilePath({ path: filePath, projectRoot });
  if (!resolved.ok) return null;
  return nativeFormatFor(resolved.absolutePath);
}
