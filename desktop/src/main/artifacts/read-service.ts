// Artifact READ paths shared by Electron IPC and the remote server, so both apply the same roots and denylist. Only
// the phone passes maxBytes; over it the answer is too-large from stat, never a prefix.
import { isUtf8 } from 'buffer';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { canonicalize } from '../../shared/artifacts/canonicalize';
import { looksBinary, EDIT_MAX_BYTES, FULL_READ_MAX_BYTES, READ_BINARY_MAX_BYTES } from '../../shared/artifacts/editable-path-policy';
import { decideOverCapRead } from '../../shared/artifacts/over-cap-read';
import { legacyText, hasUtf16Bom } from './legacy-text';
import type { ArtifactRecord } from '../../shared/artifacts/types';
import { readSidecarShared, runSidecarMigration } from './artifact-store';
import { createExistsProbe } from './exists-probe';
import { mapLimit } from '../map-limit';
import { discoveredFileRecord } from './project-file-discovery';
import { listProjects } from './central-index';
import { countArtifacts, projectAllFiles, isGatedRoot } from './projects-index';
import { importedChatCount } from '../chat-import/run-import';
import { getManagedRoots } from '../sync-spaces/service';
import { isRemovedFromLists } from '../folders-service';
import { evaluateBinaryRead, isSensitivePath } from './read-binary-access';
import { authorizeAttachmentRead } from './attachment-read';
import { isOwnRecordingFile, recordingsRootReal } from '../media/recording-store';
import { authorizeArtifactRead, isAbsoluteRecorded, judgeRelativeRecord } from './write-authorization';
import { trackedArtifacts } from './visible-artifacts';
import { invalidateSidecarIdCache } from './project-watcher';
import { searchProjectContent } from './content-search';
import { listFolderPage } from './folder-listing';
import { openRegularFile, readUpTo } from '../regular-file';

/** A drive root already ends in the separator. */
export function isWithinRoot(resolved: string, root: string, sep: string = path.sep): boolean {
  return resolved === root || resolved.startsWith(root.endsWith(sep) ? root : root + sep);
}
import type { FolderPage, FolderSort } from '../../shared/artifacts/folder-page';
import { readFolders } from '../saved-folders';
import { isPhoneDeniedFile, KEPT_ON_COMPUTER, phoneDeniedByName } from '../phone-read-deny';

const CLAUDE_DIR = path.join(os.homedir(), '.claude');

function savedProjectRoots(): string[] {
  return readFolders().map((f) => f.path);
}

/**
 * Where a relative-location record really is, or null for other records. Shared so get and save judge alike. A refusal
 * never carries the location.
 */
export async function judgeRecordLocation(projectRoot: string, artifact: ArtifactRecord): Promise<
  | { ok: true; realPath: string }
  | { ok: false; error: 'missing' | 'protected-path' | 'outside-projects' | 'not-in-home-project' }
  | { ok: false; error: 'record-unreadable'; code: string }
  | null
> {
  if (artifact.kind === 'internal' || !artifact.absolutePath || isAbsoluteRecorded(artifact.absolutePath)) return null;
  const v = await judgeRelativeRecord(projectRoot, artifact.absolutePath, savedProjectRoots());
  if (v.ok) return v;
  return v.reason === 'unreadable' ? { ok: false, error: 'record-unreadable', code: v.code } : { ok: false, error: v.reason };
}

export interface ReadCeiling {
  maxBytes?: number;
  /** Set only for a phone: refuses the phone deny list (on the resolved path). */
  refusePrivate?: boolean;
}

export interface TooLarge {
  ok: false;
  error: 'too-large';
  sizeBytes: number;
  limitBytes: number;
}

function tooLarge(sizeBytes: number, limitBytes: number): TooLarge {
  return { ok: false, error: 'too-large', sizeBytes, limitBytes };
}

/** Once per project per process. The watcher invalidation lives here to avoid an import cycle. */
async function repairSidecar(projectRoot: string): Promise<void> {
  const migration = await runSidecarMigration(projectRoot);
  if (migration.migrated) invalidateSidecarIdCache(projectRoot);
}

/** conversationId also matches versions an earlier desktop session of the same conversation wrote. */
export async function listSessionFiles(sessionId: string, projectRoot: string, conversationId?: string) {
  // A chat shown but not continued names its tab "past:<conversation id>".
  if (sessionId.startsWith('past:')) sessionId = sessionId.slice('past:'.length);
  await repairSidecar(projectRoot);
  const sidecar = await readSidecarShared(projectRoot);
  if (!sidecar || 'corrupted' in sidecar) return { ok: true, artifacts: [] };
  const result = sidecar.artifacts.filter((a) =>
    a.versions.some((v) => v.sessionId === sessionId
      || v.conversationId === sessionId
      || (!!conversationId && v.conversationId === conversationId))
  );
  return { ok: true, artifacts: result };
}

/** Saved-folder projects use their path as id and have no index entry. */
export async function listProjectFiles(projectId: string, opts?: { withCount?: boolean }) {
  const projects = await listProjects(CLAUDE_DIR);
  const p = projects.find((x) => x.id === projectId);
  const projectRoot = p ? p.path : projectId;
  await repairSidecar(projectRoot);
  const sidecar = await readSidecarShared(projectRoot);

  let tracked: any[] = [];
  if (sidecar && !('corrupted' in sidecar)) {
    tracked = trackedArtifacts(sidecar.artifacts as any[], sidecar.manualIncludes, sidecar.manualExcludes, projectRoot);
  }

  const visibleCount = opts?.withCount ? await countArtifacts(projectRoot) : undefined;
  return {
    ok: true,
    artifacts: tracked,
    ...(visibleCount !== undefined ? { visibleCount } : {}),
  };
}

/**
 * Discovery plus tracked files it missed. Gated roots return { gated: true } unless forced (the hero count does not
 * force, so Home shows none).
 */
export async function listAllFiles(projectId: string, opts?: { force?: boolean }) {
  const projects = await listProjects(CLAUDE_DIR);
  const p = projects.find((x) => x.id === projectId);
  const projectRoot = p ? p.path : projectId;
  if (isGatedRoot(projectRoot) && !opts?.force) {
    return { ok: true, files: [], truncated: false, gated: true, importedChats: undefined };
  }
  // After the gate, so an unforced call never reads or rewrites a home folder's sidecar.
  await repairSidecar(projectRoot);
  const [r, importedChats] = await Promise.all([projectAllFiles(projectRoot), importedChatCount(projectRoot)]);
  return { ok: true, files: r.files, truncated: r.truncated, ...(importedChats ? { importedChats } : {}) };
}

/** One page of one folder; no gated-root check, since one readdir is cheap. */
export async function listFolder(
  projectId: unknown,
  relDir: unknown,
  opts?: { sort?: FolderSort; offset?: number; limit?: number; snapshot?: string; namesOnly?: boolean; refusePrivate?: boolean },
): Promise<FolderPage> {
  if (typeof projectId !== 'string' || projectId.length === 0) return { ok: false, error: 'bad-request' };
  const projects = await listProjects(CLAUDE_DIR);
  const p = projects.find((x) => x.id === projectId);
  return listFolderPage(p ? p.path : projectId, relDir, opts);
}

type ResolvePathError =
  | 'bad-request'      // the call itself was malformed
  | 'not-found'        // inside the folder, nothing exists at that path
  | 'not-a-file'       // inside the folder, but a folder (or other non-file)
  | 'protected-path'   // a credential location refused for reads (editable-path-policy.ts)
  | 'kept-on-computer' // a PHONE only: the phone deny list (phone-read-deny.ts) — a key, a credential, .git…
  | 'outside-project'; // not inside the folder and not a tracked file

export type ResolvePathResult =
  | { ok: true; artifact: ArtifactRecord }
  // Set only on a computer window's not-found for a short path, after searching beside the chat's files.
  | { ok: false; error: ResolvePathError; searchedNearby?: true; elsewhere?: string[] };

/** The asking chat, plus the conversation id its earlier files carry. */
export interface NearSession { sessionId: string; conversationId?: string }

// Bounds file-system calls per click.
const NEARBY_CANDIDATE_CAP = 20;

/** A plain relative path's segments, else null. */
function shortPathSegments(clickedPath: string): string[] | null {
  if (/^(?:[\\/]|~|[A-Za-z]:)/.test(clickedPath)) return null;
  const segs = clickedPath.replace(/\\/g, '/').split('/').filter((s) => s !== '' && s !== '.');
  return segs.length === 0 || segs.includes('..') ? null : segs;
}

/**
 * Candidates for a SHORT tapped path beside files this chat recorded (the assistant may have cd'd). Only plain
 * relative paths; segments compared case-insensitively; newest first. No disk access.
 */
export function nearbyCandidates(clickedPath: string, recordAbsolutes: readonly string[], cap = NEARBY_CANDIDATE_CAP): string[] {
  const segs = shortPathSegments(clickedPath);
  if (!segs) return [];
  const want = segs.slice(0, -1).map((s) => s.toLowerCase());
  const out: string[] = [];
  const seen = new Set<string>();
  for (const abs of recordAbsolutes) {
    const dir = abs.replace(/\\/g, '/').split('/').slice(0, -1);
    if (dir.length <= want.length) continue;
    const tail = dir.slice(dir.length - want.length).map((s) => s.toLowerCase());
    if (tail.some((s, i) => s !== want[i])) continue;
    const candidate = [...dir.slice(0, dir.length - want.length), ...segs].join('/');
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    out.push(candidate);
    if (out.length >= cap) break;
  }
  return out;
}

/** Refused and missing candidates are omitted alike, so this cannot probe for protected files. */
async function findBesideSessionFiles(
  projectRoot: string,
  clickedPath: string,
  alreadyTried: string,
  artifacts: readonly ArtifactRecord[],
  near: NearSession,
  refusePrivate?: boolean,
): Promise<string[]> {
  const mine = artifacts
    .filter((a) => a.versions.some((v) => v.sessionId === near.sessionId
      || (!!near.conversationId && v.conversationId === near.conversationId)))
    .sort((a, b) => (b.lastModified ?? '').localeCompare(a.lastModified ?? ''));
  const absolutes = mine.map((a) => trackedAbsolutePlain(a, projectRoot)).filter((p): p is string => !!p);
  const candidates = nearbyCandidates(clickedPath, absolutes).filter((c) => canonicalize(c, null) !== alreadyTried);
  const found: string[] = [];
  for (const candidate of candidates) {
    try {
      const auth = await authorizeArtifactRead(projectRoot, candidate, false);
      if (!auth.ok) continue;
      if (refusePrivate && await isPhoneDeniedFile(candidate, auth.realPath)) continue;
      if ((await fs.promises.stat(auth.realPath)).isFile()) found.push(candidate);
    } catch { /* unreadable: not offered */ }
  }
  return found;
}

/** Comparable form (lowercased on Windows). */
function trackedAbsoluteForm(a: ArtifactRecord, projectRoot: string): string | null {
  const plain = trackedAbsolutePlain(a, projectRoot);
  return plain === null ? null : canonicalize(plain, null);
}

/** The same with real capitalisation, for showing to the user. */
function trackedAbsolutePlain(a: ArtifactRecord, projectRoot: string): string | null {
  const plain = (p: string) => path.resolve(p).replace(/\\/g, '/');
  if (a.kind === 'internal') return a.path ? plain(path.join(projectRoot, a.path)) : null;
  // Never match a relative absolutePath.
  return a.absolutePath && isAbsoluteRecorded(a.absolutePath) ? plain(a.absolutePath) : null;
}

/**
 * Which file does a tapped chat path name? Order matters:
 * 1. tracked records, so a file keeps its id even when gone
 * 2. outside the folder is decided from strings alone, so this cannot test whether paths exist
 * 3. else symlink-resolving read check, then stat
 * 4. nearSession: a short path is also tried beside the chat's files
 */
export async function resolveArtifactPath(
  projectRoot: unknown,
  clickedPath: unknown,
  opts?: { refusePrivate?: boolean; nearSession?: NearSession },
): Promise<ResolvePathResult> {
  const answer = await resolveInFolder(projectRoot, clickedPath, opts);
  const near = opts?.nearSession;
  if (answer.ok || answer.error !== 'not-found' || !near) return answer;
  // The renderer's message claims a nearby search only when one ran.
  if (!shortPathSegments(clickedPath as string)) return answer;
  const root = projectRoot as string;
  const tapped = clickedPath as string;
  const sidecar = await readSidecarShared(root);
  const artifacts = sidecar && !('corrupted' in sidecar) ? sidecar.artifacts : [];
  const tried = canonicalize(path.resolve(root, tapped), null);
  const elsewhere = await findBesideSessionFiles(root, tapped, tried, artifacts, near, opts?.refusePrivate);
  return { ok: false, error: 'not-found', searchedNearby: true, ...(elsewhere.length > 0 ? { elsewhere } : {}) };
}

async function resolveInFolder(
  projectRoot: unknown,
  clickedPath: unknown,
  opts?: { refusePrivate?: boolean },
): Promise<ResolvePathResult> {
  if (typeof projectRoot !== 'string' || projectRoot.length === 0
      || typeof clickedPath !== 'string' || clickedPath.length === 0) {
    return { ok: false, error: 'bad-request' };
  }
  // ~ is this computer's home, not the asker's.
  const expanded = clickedPath === '~' || /^~[\\/]/.test(clickedPath)
    ? path.join(os.homedir(), clickedPath.slice(1))
    : clickedPath;
  const absolute = path.resolve(projectRoot, expanded);
  const target = canonicalize(absolute, null);

  const sidecar = await readSidecarShared(projectRoot);
  if (sidecar && !('corrupted' in sidecar)) {
    const matches = sidecar.artifacts.filter((a) => trackedAbsoluteForm(a, projectRoot) === target);
    // A live record beats a deleted one with the same path.
    const hit = matches.find((a) => a.status !== 'deleted') ?? matches[0];
    if (hit) return { ok: true, artifact: hit };
  }

  // path.relative, not canonicalize(): canonicalize treats backslash as a separator, so a crafted path read as inside
  // while realpath ran outside. It is also case-insensitive on Windows.
  const rel = path.relative(path.resolve(projectRoot), absolute);
  const inside = rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
  if (!inside) return { ok: false, error: 'outside-project' };

  let auth: Awaited<ReturnType<typeof authorizeArtifactRead>>;
  try {
    auth = await authorizeArtifactRead(projectRoot, absolute, true);
  } catch (e: any) {
    // A path through a file.
    if (e?.code === 'ENOTDIR') return { ok: false, error: 'not-found' };
    throw e;
  }
  if (!auth.ok) {
    if ('orphan' in auth) return { ok: false, error: 'not-found' };
    // The resolved path left the folder (a link).
    return { ok: false, error: auth.error === 'protected-path' ? 'protected-path' : 'outside-project' };
  }
  // The answer has mtime and size, so refuse a phone here too.
  if (opts?.refusePrivate && await isPhoneDeniedFile(absolute, auth.realPath)) return { ok: false, error: KEPT_ON_COMPUTER };
  let st: fs.Stats;
  try {
    st = await fs.promises.stat(auth.realPath);
  } catch (e: any) {
    if (e?.code === 'ENOENT') return { ok: false, error: 'not-found' };
    throw e;
  }
  if (!st.isFile()) return { ok: false, error: 'not-a-file' };
  return { ok: true, artifact: discoveredFileRecord(canonicalize(absolute, projectRoot), st.mtime.toISOString()) };
}

/** full reads more of a truncated file, still bounded. */
export async function readArtifactText(
  projectRoot: string,
  artifactId: string,
  opts?: { full?: boolean } & ReadCeiling,
) {
  const sidecar = await readSidecarShared(projectRoot);
  const artifact = (sidecar && !('corrupted' in sidecar))
    ? sidecar.artifacts.find((a) => a.id === artifactId)
    : undefined;

  let fullPath: string;
  let trusted: { resolvedPath?: string } = {};
  if (artifact && artifact.kind !== 'internal' && artifact.absolutePath && !isAbsoluteRecorded(artifact.absolutePath)) {
    // An unrepaired ../ record: open it only where the repair would trust it, else say why (never "missing" unless it
    // is). A refusal carries no location.
    const verdict = (await judgeRecordLocation(projectRoot, artifact))!;
    if (!verdict.ok) return verdict.error === 'missing' ? { ok: true, artifact, content: null, orphan: true } : verdict;
    fullPath = verdict.realPath;
    // Byte viewers read by absolute path: hand them the judged location.
    trusted = { resolvedPath: canonicalize(verdict.realPath, null) };
  } else if (artifact) {
    fullPath = artifact.kind === 'internal'
      ? path.join(projectRoot, artifact.path)
      : artifact.absolutePath!;
  } else {
    // A discovered id is a relative path; refuse escapes.
    const resolved = path.resolve(projectRoot, artifactId);
    const root = path.resolve(projectRoot);
    if (!isWithinRoot(resolved, root)) {
      return { ok: false, error: 'artifact-not-found' };
    }
    fullPath = resolved;
  }

  // What the system refuses or cannot find is an answer, not a thrown system message.
  const refusedBySystem = (e: any) => {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return { ok: true as const, ...trusted, artifact: artifact ?? null, content: null, orphan: true };
    if (e?.code === 'EACCES' || e?.code === 'EPERM') return { ok: false as const, error: 'permission-denied' };
    throw e;
  };

  // All judged on the RESOLVED path.
  let readAuth: Awaited<ReturnType<typeof authorizeArtifactRead>>;
  try {
    readAuth = await authorizeArtifactRead(projectRoot, fullPath, !artifact || artifact.kind === 'internal');
  } catch (e: any) {
    return refusedBySystem(e);
  }
  if (!readAuth.ok) {
    if ('orphan' in readAuth) return { ok: true, ...trusted, artifact: artifact ?? null, content: null, orphan: true };
    return { ok: false, error: readAuth.error };
  }
  const realPath = readAuth.realPath;
  if (opts?.refusePrivate && await isPhoneDeniedFile(fullPath, realPath)) return { ok: false, error: KEPT_ON_COMPUTER };

  let opened: Awaited<ReturnType<typeof openRegularFile>>;
  try {
    opened = await openRegularFile(realPath);
  } catch (e: any) {
    return refusedBySystem(e);
  }
  if (!opened) return { ok: false, error: 'not-a-file', ...trusted };
  const { fh, st } = opened;
  let content: string | null = null;
  let binary = false;
  let older: string | null = null;
  try {
    // Size gate before reading. A too-large trusted ../ file needs its judged location for Download.
    if (opts?.maxBytes !== undefined && st.size > opts.maxBytes) return { ...tooLarge(st.size, opts.maxBytes), ...trusted };

    // Over the cap, sniff the head: images are not text; text returns a prefix.
    const overCap = (win: Buffer, sizeBytes: number) => {
      const legacy = legacyText(win, true);
      const d = legacy !== null ? { content: legacy, binary: false, truncated: true } : decideOverCapRead(win.subarray(0, 8192), win);
      return {
        ...(legacy !== null ? { olderEncoding: true } : {}),
        ok: true, ...trusted, artifact: artifact ?? null, orphan: false,
        content: d.content, binary: d.binary, truncated: d.truncated,
        sizeBytes, mtimeMs: st.mtimeMs,
      };
    };
    const wantsFull = opts?.full === true && st.size <= FULL_READ_MAX_BYTES;
    if (st.size > EDIT_MAX_BYTES && !wantsFull) {
      const head = (await readUpTo(fh, 8192)).bytes;
      // UTF-16 is full of zero bytes, so its mark is checked before the binary sniff.
      const imageLike = looksBinary(head) && !hasUtf16Bom(head);
      return overCap(imageLike ? head : (await readUpTo(fh, EDIT_MAX_BYTES, EDIT_MAX_BYTES)).bytes, st.size);
    }

    // st.size is what the file was; bound the read too.
    const cap = wantsFull ? FULL_READ_MAX_BYTES : EDIT_MAX_BYTES;
    const limit = Math.min(cap, opts?.maxBytes ?? cap);
    const { bytes: buf, more } = await readUpTo(fh, limit, st.size);
    if (more) {
      const size = Math.max((await fh.stat()).size, limit + 1);
      if (opts?.maxBytes !== undefined && limit === opts.maxBytes) return { ...tooLarge(size, limit), ...trusted };
      return overCap(buf.subarray(0, EDIT_MAX_BYTES), size);
    }
    // Text in an older encoding is shown, and flagged so nothing saves over its bytes.
    older = legacyText(buf);
    // Binary decoded as utf8 is garbage.
    binary = older === null && (looksBinary(buf.subarray(0, 8192)) || !isUtf8(buf));
    if (!binary) content = older ?? buf.toString('utf8');
  } finally {
    await fh.close();
  }
  // mtimeMs is the save's concurrency token; size and truncated go on every response.
  return { ok: true, ...trusted, artifact: artifact ?? null, content, orphan: false, binary,
           ...(older !== null ? { olderEncoding: true } : {}),
           // A link may end at a password or key file under an innocent name: the editor keeps no draft of those.
           ...(await isPhoneDeniedFile(fullPath, realPath) ? { secret: true } : {}),
           truncated: false, sizeBytes: st.size, mtimeMs: st.mtimeMs };
}

/** Recorded AND resolved forms: reads compare real paths, so a root saved through a symlink would refuse its own files. */
async function withRealForms(paths: readonly string[]): Promise<Set<string>> {
  const out = new Set<string>();
  await Promise.all(paths.map(async (p) => {
    if (!p) return;
    out.add(canonicalize(p, null));
    const real = await fs.promises.realpath(p).catch(() => null);
    if (real) out.add(canonicalize(real, null));
  }));
  return out;
}

async function knownRoots(): Promise<string[]> {
  const saved = readFolders();
  return [...await withRealForms([
    ...saved.map((f) => f.path),
    // WHY: a project under YouCoded/Projects is on the project list without a saved entry (one downloaded from another device is one)
    ...(getManagedRoots()?.listProjects() ?? []).map((p) => p.path).filter((p) => !isRemovedFromLists(p, saved)),
    ...(await listProjects(CLAUDE_DIR)).map((p) => p.path),
  ])];
}

async function trackedExternalPaths(roots: string[]): Promise<Set<string>> {
  const recorded: string[] = [];
  for (const root of roots) {
    const sidecar = await readSidecarShared(root).catch(() => null);
    if (!sidecar || 'corrupted' in sidecar) continue;
    for (const a of sidecar.artifacts) {
      if (a.kind === 'external' && a.absolutePath) recorded.push(a.absolutePath);
    }
    for (const inc of sidecar.manualIncludes) recorded.push(inc.path);
  }
  return withRealForms(recorded);
}

/** The remote host gates every root a phone names on this. */
export async function isKnownRoot(root: unknown, extraRoots: readonly string[] = []): Promise<boolean> {
  if (typeof root !== 'string' || root.length === 0) return false;
  const known = new Set([...await knownRoots(), ...await withRealForms(extraRoots)]);
  for (const form of await withRealForms([root])) if (known.has(form)) return true;
  return false;
}

export async function isKnownProjectRef(projectId: unknown, extraRoots: readonly string[] = []): Promise<boolean> {
  if (typeof projectId !== 'string' || projectId.length === 0) return false;
  if ((await listProjects(CLAUDE_DIR)).some((p) => p.id === projectId)) return true;
  return isKnownRoot(projectId, extraRoots);
}

export type BytesAuthorization =
  | { ok: true; realPath: string }
  // Or the I/O error's text.
  | { ok: false; error: string };

/**
 * May this path be handed out as raw bytes? Resolved first: canonicalize() is string work, so a link inside a project
 * pointing at a secret would otherwise pass. Used by read-binary and Download. A private file is refused whatever
 * folder it is in.
 */
export async function authorizeBytesRead(
  absolutePath: unknown,
  /** Open chats' folders: this computer's windows, and paired screens (card #112). */
  extraRoots: readonly string[] = [],
  anyFolder = false,
): Promise<BytesAuthorization> {
  if (typeof absolutePath !== 'string' || absolutePath.length === 0) {
    return { ok: false, error: 'no path' };
  }
  let realPath: string;
  try {
    realPath = await fs.promises.realpath(absolutePath);
  } catch (e: any) {
    return { ok: false, error: e?.code === 'ENOENT' ? 'orphan' : String(e?.message ?? e) };
  }
  const canon = canonicalize(realPath, null);
  if (!isSensitivePath(canon) && await (await import('../mesh/side-files/list')).isKeptAttachment(realPath)) return { ok: true, realPath };
  // Saved and indexed roots, plus the open chats' folders the caller passes. Two other exceptions: a file attached
  // to a chat on another device, as the Mesh keeps it here, and the recorder's own files under ~/.youcoded/recordings.
  if (!isSensitivePath(canon) && isOwnRecordingFile(realPath, (await recordingsRootReal(os.homedir())) ?? '')) return { ok: true, realPath };
  const roots = [...new Set([...await knownRoots(), ...await withRealForms(extraRoots)])];
  let verdict = evaluateBinaryRead(canon, roots, new Set());
  if (verdict === 'outside-roots') {
    verdict = evaluateBinaryRead(canon, roots, await trackedExternalPaths(roots));
  }
  // anyFolder: a paired screen may attach any file on the computer, so it may see it; its caller applies the private list.
  if (verdict === 'outside-roots' && anyFolder) verdict = 'allowed';
  if (verdict !== 'allowed') return { ok: false, error: 'not-allowed' };
  return { ok: true, realPath };
}

/** Base64 for the binary viewers; the renderer cannot fetch file:// URLs. */
export async function readArtifactBytes(absolutePath: unknown, opts?: ReadCeiling & { raw?: boolean; attachment?: boolean; extraRoots?: readonly string[]; anyFolder?: boolean }) {
  try {
    // `attachment` is a narrower door, not a wider one: only the attached-picture folders, never a project.
    const auth = opts?.attachment ? await authorizeAttachmentRead(absolutePath) : await authorizeBytesRead(absolutePath, opts?.extraRoots, opts?.anyFolder);
    if (!auth.ok) return auth;
    if (opts?.refusePrivate && await isPhoneDeniedFile(absolutePath as string, auth.realPath)) return { ok: false, error: KEPT_ON_COMPUTER };
    // The phone's ceiling is the smaller one.
    const limit = Math.min(opts?.maxBytes ?? READ_BINARY_MAX_BYTES, READ_BINARY_MAX_BYTES);
    const opened = await openRegularFile(auth.realPath);
    if (!opened) return { ok: false, error: 'not-a-file' };
    const { fh, st } = opened;
    try {
      if (st.size > limit) return tooLarge(st.size, limit);
      const { bytes: buf, more } = await readUpTo(fh, limit, st.size);
      if (more) return tooLarge(Math.max((await fh.stat()).size, limit + 1), limit);
      // raw: a computer window takes bytes as-is (base64 costs a sync encode and a slow decode); a phone's bridge is
      // JSON. mtimeMs + size key preview caches; size is what was actually read.
      const stamp = { mtimeMs: Math.round(st.mtimeMs), size: buf.byteLength };
      if (opts?.raw) return { ok: true, bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), ...stamp };
      return { ok: true, base64: buf.toString('base64'), ...stamp };
    } finally {
      await fh.close();
    }
  } catch (e: any) {
    return { ok: false, error: e?.code === 'ENOENT' ? 'orphan' : String(e?.message ?? e) };
  }
}

export async function searchArtifactContent(projectRoot: unknown, query: unknown, opts?: { refusePrivate?: boolean }) {
  if (typeof projectRoot !== 'string' || projectRoot.length === 0 || typeof query !== 'string') {
    return Promise.resolve({ ok: false, hits: [], truncated: false, error: 'projectRoot and query are required' });
  }
  // The globs only skip names BELOW the root, so a denied root is refused outright.
  if (opts?.refusePrivate && await isPhoneDeniedFile(projectRoot)) {
    return { ok: false, hits: [], truncated: false, error: 'This folder is kept on the computer and isn’t available over remote access.' };
  }
  if (!opts?.refusePrivate) return searchProjectContent(projectRoot, query, opts);
  const deniedByName = await phoneDeniedByName(projectRoot);
  const found = await searchProjectContent(projectRoot, query, { ...opts, skip: deniedByName });
  // By name so far; links are followed here, like any other read.
  const kept = new Map<string, boolean>();
  for (const { path: rel } of found.hits) if (!kept.has(rel)) kept.set(rel, !(await isPhoneDeniedFile(path.join(projectRoot, rel))));
  return { ...found, hits: found.hits.filter((h) => kept.get(h.path)) };
}

/** Which requested artifacts still exist on disk; does not mutate the sidecar. */
export async function checkArtifactExistence(projectRoot: string, artifactIds: string[]) {
  if (!projectRoot || !Array.isArray(artifactIds) || artifactIds.length === 0) {
    return { ok: true, missingIds: [] as string[] };
  }
  const sidecar = await readSidecarShared(projectRoot);
  if (!sidecar || 'corrupted' in sidecar) return { ok: true, missingIds: [] as string[] };
  const wanted = new Set(artifactIds);
  const byId = new Map<string, (typeof sidecar.artifacts)[number]>();
  for (const a of sidecar.artifacts) if (wanted.has(a.id)) byId.set(a.id, a);
  const probe = createExistsProbe();
  const results = await mapLimit(
    artifactIds,
    32,
    async (id) => {
      const a = byId.get(id);
      if (!a) return id; // unknown id treated as missing
      // A relative external would resolve against the process cwd: treat as missing.
      const fullPath = a.kind === 'internal'
        ? path.join(projectRoot, a.path)
        : a.absolutePath;
      if (!fullPath) return id;
      if (a.kind !== 'internal' && !isAbsoluteRecorded(fullPath)) {
        // A ../ record is resolved against the project; only a truly absent file reads as missing.
        const verdict = await judgeRelativeRecord(projectRoot, fullPath, savedProjectRoots());
        return !verdict.ok && verdict.reason === 'missing' ? id : null;
      }
      return (await probe.exists(fullPath)) ? null : id;
    }
  );
  return { ok: true, missingIds: results.filter((x): x is string => x !== null) };
}
