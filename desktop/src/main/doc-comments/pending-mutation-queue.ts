// The app's end of the Claude Code script's Word/Excel requests: `.youcoded/comments/.pending/<id>.json`
// in, `<id>.result.json` out. Tied to the chat's lifetime, not to any open comments pane.
// Security: anything can drop a file there, so only the watcher's verified root and the chat's secret count.
import chokidar, { FSWatcher } from 'chokidar';
import { promises as fs } from 'fs';
import { timingSafeEqual } from 'crypto';
import os from 'os';
import path from 'path';
import { mutateFileUnderLock } from '../artifacts/cas-write';
import { refuseUnknownProjectRoot } from './doc-comments-gate';
import {
  listNativeComments,
  nativeComments,
  OUTSIDE_FILE_APPROVED,
  type OutsideApproval,
} from './doc-comments-dispatch';
import { resolveSourceFilePath } from './doc-comments-store';
import { claimOutsideApproval } from '../cc-outside-comments';
import type {
  CommentReply,
  PendingMutationRequest,
  PendingMutationResult,
} from '../../shared/doc-comments-types';

const PENDING_SUBDIR = '.pending';

/** Small on purpose: the script writes by atomic rename and gives up after 8 s. */
const STABILITY_THRESHOLD_MS = 200;

/** Backup check only: a clone stamps planted files "now", so the token is the real boundary. */
const FRESHNESS_MARGIN_MS = 5000;

/** A result nobody read (the script gave up or was killed) is swept after this long. */
const STALE_RESULT_MS = 60 * 60 * 1000;

interface Entry {
  watcher: FSWatcher | null;
  realRoot: string;
  refs: Map<string, string>; // Claude Code session id -> that session's own request token
  pendingDir: string;
  inFlight: Set<string>; // request ids currently being applied — guards a duplicate chokidar 'add'
  startedAt: number;
  stopped: boolean;
  gapRescanTimers: ReturnType<typeof setTimeout>[];
}

const entries = new Map<string, Entry>(); // realpathed project root -> entry

function isRequestFile(absPath: string): boolean {
  return absPath.endsWith('.json') && !absPath.endsWith('.result.json');
}

function requestIdFromPath(absPath: string): string {
  return path.basename(absPath, '.json');
}

/** Constant-time. Length and type are checked first because `timingSafeEqual` throws on a mismatch. */
function tokensMatch(a: unknown, b: string): boolean {
  if (typeof a !== 'string' || a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/** The session whose token `req.token` matches, among ALL sessions currently
 *  sharing this entry's queue — several Claude Code sessions can share one
 *  project root, each with its own independently-generated token. Null: none. */
function tokenOwner(entry: Entry, req: PendingMutationRequest): string | null {
  for (const [sessionId, token] of entry.refs) {
    if (tokensMatch(req.token, token)) return sessionId;
  }
  return null;
}

/** Kept for an Office editor that cannot take it yet: the assistant is told "queued", not "failed". */
const isQueued = (r: object): boolean => 'queued' in r && (r as { queued?: unknown }).queued === true;

/** An outside-project Word/Excel file needs the app's own record of the person's approval: the chat's
 *  secret alone is not enough, because the assistant can read it. */
async function targetScope(reqPath: string, trustedProjectRoot: string, sessionId: string): Promise<{ path: string; projectRoot?: string; outsideApproval?: OutsideApproval } | { refused: string }> {
  if (path.isAbsolute(reqPath)) {
    const inside = await resolveSourceFilePath({ path: reqPath, projectRoot: trustedProjectRoot });
    if (!inside.ok && inside.error === 'path-outside-project') {
      const real = await fs.realpath(reqPath).catch(() => reqPath);
      if (!(await claimOutsideApproval(sessionId, real))) return { refused: 'outside-file-not-approved' };
      return { path: reqPath, outsideApproval: OUTSIDE_FILE_APPROVED };
    }
  }
  return { path: reqPath, projectRoot: trustedProjectRoot };
}

async function applyRequest(req: PendingMutationRequest, trustedProjectRoot: string, sessionId: string): Promise<PendingMutationResult> {
  const format = req.format;
  const base = await targetScope(req.path, trustedProjectRoot, sessionId);
  if ('refused' in base) return { ok: false, error: base.refused };
  if (req.kind === 'list') {
    const result = await listNativeComments(format, base);
    return result.ok ? { ok: true, comments: result.comments } : { ok: false, error: result.error };
  }
  if (req.kind === 'add') {
    const args = { ...base, selector: req.selector!, text: req.text ?? '', author: req.author ?? 'assistant' };
    const result = await nativeComments.add(format, args);
    if (isQueued(result)) return { ok: true, queued: true };
    return result.ok ? { ok: true, id: (result as { id: string }).id } : { ok: false, error: result.error };
  }
  if (req.kind === 'reply') {
    const args = { ...base, id: req.commentId!, text: req.text ?? '', author: req.author ?? 'assistant' };
    const result = await nativeComments.reply(format, args);
    if (isQueued(result)) return { ok: true, queued: true };
    if (!result.ok) return { ok: false, error: result.error };
    // A reply's ordinal id cannot be predicted by the caller, so the reply rides the answer.
    const reply = (result as { reply?: CommentReply }).reply;
    return reply !== undefined ? { ok: true, reply } : { ok: true };
  }
  if (req.kind === 'resolve') {
    const args = { ...base, id: req.commentId!, by: req.author ?? 'assistant' };
    const result = await nativeComments.resolve(format, args);
    if (isQueued(result)) return { ok: true, queued: true };
    return result.ok ? { ok: true } : { ok: false, error: result.error };
  }
  if (req.kind === 'reopen') {
    const args = { ...base, id: req.commentId!, by: req.author ?? 'assistant' };
    const result = await nativeComments.reopen(format, args);
    if (isQueued(result)) return { ok: true, queued: true };
    return result.ok ? { ok: true } : { ok: false, error: result.error };
  }
  if (req.kind === 'move') {
    const args = { ...base, id: req.commentId!, newSelector: req.newSelector! };
    const result = await nativeComments.move(format, args);
    if (isQueued(result)) return { ok: true, queued: true };
    if (!result.ok) return { ok: false, error: result.error };
    // An Excel move changes the id: pass it on so a follow-up call need not scan the whole workbook.
    const id = (result as { id?: string }).id;
    return id !== undefined ? { ok: true, id } : { ok: true };
  }
  // A malformed or forged `kind` must not fall through into `move`.
  return { ok: false, error: 'unknown-mutation-kind' };
}

async function writeResult(resultPath: string, result: PendingMutationResult): Promise<void> {
  await mutateFileUnderLock(resultPath, () => JSON.stringify(result));
}

/** Best-effort: results, requests and claims left behind by a script or app that died. */
async function sweepStaleResults(pendingDir: string): Promise<void> {
  let names: string[];
  try {
    names = await fs.readdir(pendingDir);
  } catch {
    return;
  }
  const now = Date.now();
  await Promise.all(names
    // Also leftover requests (a session killed mid-wait) and claims (the app
    // killed mid-apply, or a malformed request set aside) — an hour old is
    // never still wanted, and they otherwise pile up in the project folder.
    .filter((name) => name.endsWith('.json') || name.endsWith('.claimed'))
    .map(async (name) => {
      const full = path.join(pendingDir, name);
      try {
        const stat = await fs.stat(full);
        if (now - stat.mtimeMs > STALE_RESULT_MS) await fs.unlink(full);
      } catch {
        // vanished, or a races-with-someone-else's-unlink — nothing to sweep
      }
    }));
}

async function isFreshEnough(entry: Entry, absPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(absPath);
    return stat.mtimeMs >= entry.startedAt - FRESHNESS_MARGIN_MS;
  } catch {
    return false; // vanished before we could even check — nothing to process
  }
}

async function handleNewRequest(entry: Entry, absPath: string): Promise<void> {
  const id = requestIdFromPath(absPath);
  if (entry.inFlight.has(id)) return; // a duplicate chokidar 'add' for the same file
  entry.inFlight.add(id);
  try {
    if (!(await isFreshEnough(entry, absPath))) {
      // Planted or stale. Left in place: deleting it would look the same as having applied it.
      return;
    }
    // Claim by rename before acting: a script that times out deletes its request, so exactly one side wins
    // and a slow request is never applied after the assistant was told it failed (then retried).
    const claimedPath = path.join(entry.pendingDir, `${id}.claimed`);
    try {
      await fs.rename(absPath, claimedPath);
    } catch {
      return; // withdrawn by its sender, or vanished — nothing to do
    }
    let raw: string;
    try {
      raw = await fs.readFile(claimedPath, 'utf8');
    } catch {
      return;
    }
    let req: PendingMutationRequest;
    try {
      req = JSON.parse(raw);
    } catch {
      // No trustworthy id to name a result after: drop it, and the script's poll times out.
      await fs.unlink(claimedPath).catch(() => { /* already gone */ });
      return;
    }
    // Security: the body is untrusted. An id that differs from the file name (such as "../../x") would
    // write the answer outside `.pending`.
    if (!req || typeof req !== 'object' || typeof req.id !== 'string' || req.id !== id) {
      await fs.unlink(claimedPath).catch(() => { /* benign: the request file is already gone, which is what we wanted */ });
      return;
    }
    const resultPath = path.join(entry.pendingDir, `${id}.result.json`);
    let result: PendingMutationResult;
    const owner = tokenOwner(entry, req);
    if (owner === null) {
      // Security: the authorization boundary. No valid token, not from a chat this queue serves.
      result = { ok: false, error: 'invalid-request-token' };
    } else {
      try {
        result = await applyRequest(req, entry.realRoot, owner);
      } catch (err) {
        result = { ok: false, error: err instanceof Error ? err.message : 'apply-failed' };
      }
    }
    await writeResult(resultPath, result);
    await fs.unlink(claimedPath).catch(() => { /* already gone */ });
    void sweepStaleResults(entry.pendingDir);
  } finally {
    entry.inFlight.delete(id);
  }
}

/** One ref per chat on a shared per-project watcher; the request must carry that chat's `token`. */
export async function startPendingMutationQueue(sessionId: string, projectRoot: string, token: string): Promise<void> {
  let realRoot: string;
  try {
    realRoot = await fs.realpath(projectRoot);
  } catch {
    return; // the project directory vanished before this could start — nothing to watch
  }
  // Never treat the bare temp directory as a project: tests use it as a stand-in cwd, and a real
  // `.youcoded/` would be left in the shared temp root.
  if (realRoot === (await fs.realpath(os.tmpdir()).catch(() => os.tmpdir()))) return;
  // The same known-folder gate as every other comment surface; the chat's own cwd counts.
  const gated = await refuseUnknownProjectRoot(realRoot, [realRoot]);
  if (gated) return;
  const existing = entries.get(realRoot);
  if (existing) {
    existing.refs.set(sessionId, token);
    return;
  }
  const pendingDir = path.join(realRoot, '.youcoded', 'comments', PENDING_SUBDIR);
  const entry: Entry = {
    watcher: null,
    realRoot,
    refs: new Map([[sessionId, token]]),
    pendingDir,
    inFlight: new Set(),
    startedAt: Date.now(),
    stopped: false,
    gapRescanTimers: [],
  };
  entries.set(realRoot, entry);
  try { await fs.mkdir(pendingDir, { recursive: true }); } catch { /* best-effort, mirrors doc-comments-watcher.ts */ }
  void sweepStaleResults(pendingDir); // opportunistic, on every watcher start
  try {
    const watcher = chokidar.watch(pendingDir, {
      // A request written just before the watcher starts must not be missed.
      ignoreInitial: false,
      followSymlinks: false,
      awaitWriteFinish: { stabilityThreshold: STABILITY_THRESHOLD_MS, pollInterval: 50 },
    });
    // Registered before 'ready': files found by the initial scan fire 'add' before it.
    watcher.on('add', (absPath: string) => {
      if (isRequestFile(absPath)) void handleNewRequest(entry, absPath);
    });
    watcher.on('error', () => { /* degrade: no live queue processing until the next session start */ });
    await new Promise<void>((resolve) => {
      watcher.once('ready', () => resolve());
      watcher.once('error', () => resolve());
    });
    if (entry.stopped) { await watcher.close(); return; }
    entry.watcher = watcher;
    if (process.platform === 'darwin') scheduleGapRescans(entry);
  } catch {
    // No live processing — an MCP script's own poll will time out honestly
    // (claude-code-doc-comments-mcp.ts) rather than this throwing into
    // session-manager.ts's own session-creation path.
  }
}

// macOS starts delivering events a moment after 'ready', so a request written then fires no 'add':
// rescan a few times. Only files that have stopped changing are taken.
const GAP_RESCAN_DELAYS_MS = [300, 1_000, 2_500, 5_000];
const GAP_RESCAN_SETTLED_MS = STABILITY_THRESHOLD_MS * 2;

function scheduleGapRescans(entry: Entry): void {
  for (const delay of GAP_RESCAN_DELAYS_MS) {
    const t = setTimeout(() => { void rescanPending(entry); }, delay);
    t.unref?.();
    entry.gapRescanTimers.push(t);
  }
}

async function rescanPending(entry: Entry): Promise<void> {
  if (entry.stopped) return;
  let names: string[];
  try { names = await fs.readdir(entry.pendingDir); } catch { return; }
  for (const name of names) {
    const absPath = path.join(entry.pendingDir, name);
    if (!isRequestFile(absPath)) continue;
    try {
      if (Date.now() - (await fs.stat(absPath)).mtimeMs < GAP_RESCAN_SETTLED_MS) continue;
    } catch { continue; }
    if (entry.stopped) return;
    void handleNewRequest(entry, absPath);
  }
}

function closeEntry(realRoot: string, entry: Entry): void {
  entry.stopped = true;
  for (const t of entry.gapRescanTimers) clearTimeout(t);
  entry.gapRescanTimers = [];
  entries.delete(realRoot);
  void entry.watcher?.close().catch(() => { /* already dead */ });
}

/** Drop `sessionId`'s ref; closes the watcher once the last session sharing
 *  this project ends. Called from ipc-handlers.ts's own `session-exit`
 *  listener. */
export async function stopPendingMutationQueue(sessionId: string, projectRoot: string): Promise<void> {
  let realRoot: string;
  try {
    realRoot = await fs.realpath(projectRoot);
  } catch {
    return;
  }
  const entry = entries.get(realRoot);
  if (!entry) return;
  entry.refs.delete(sessionId);
  if (entry.refs.size === 0) closeEntry(realRoot, entry);
}

/** Test helper: tear everything down between cases. */
export function __resetPendingMutationQueueForTest(): void {
  for (const [realRoot, entry] of entries) closeEntry(realRoot, entry);
}
