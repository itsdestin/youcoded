// The artifact READ paths, as functions both transports call.
//
// WHY this module exists (remote access batch 3, technical design 2026-09-10
// §8): these bodies lived inline in ipc-handlers.ts, so a phone talking to the
// host over the WebSocket reached only what remote-server.ts had copied — one
// channel of fourteen. Everything else fell to its `unsupported` default and
// the phone's Files screens were empty. Moving the bodies here means the
// Electron handler and the remote `case` are two callers of ONE function: same
// roots, same denylist, same answer (contract row R7 — "with the same private
// paths hidden").
//
// The one divergence is `maxBytes`: the phone's preview ceilings
// (shared/remote-file-limits.ts) are smaller than the desktop's, and only the
// remote caller passes them. Over the ceiling the answer is
// `{ ok:false, error:'too-large', sizeBytes, limitBytes }` decided from `stat`
// alone — never a prefix, never a read (§9).
import { isUtf8 } from 'buffer';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { canonicalize } from '../../shared/artifacts/canonicalize';
import { looksBinary, EDIT_MAX_BYTES, FULL_READ_MAX_BYTES, READ_BINARY_MAX_BYTES } from '../../shared/artifacts/editable-path-policy';
import { decideOverCapRead } from '../../shared/artifacts/over-cap-read';
import type { ArtifactRecord } from '../../shared/artifacts/types';
import { readSidecarShared, runSidecarMigration } from './artifact-store';
import { createExistsProbe } from './exists-probe';
import { mapLimit } from '../map-limit';
import { discoveredFileRecord } from './project-file-discovery';
import { listProjects } from './central-index';
import { countArtifacts, projectAllFiles, isGatedRoot } from './projects-index';
import { evaluateBinaryRead, isSensitivePath } from './read-binary-access';
import { isOwnRecordingFile, recordingsRootReal } from '../media/recording-store';
import { authorizeArtifactRead, isAbsoluteRecorded, judgeRelativeRecord } from './write-authorization';
import { trackedArtifacts } from './visible-artifacts';
import { invalidateSidecarIdCache } from './project-watcher';
import { searchProjectContent } from './content-search';
import { listFolderPage } from './folder-listing';
import { openRegularFile, readUpTo } from '../regular-file';

/**
 * String-level "is this path the root or inside it" check (both already resolved).
 * WHY: a drive root ("/" or "C:\\") already ends in the separator, so appending
 * another one made the prefix unmatchable and every file in such a project was
 * refused as not found.
 */
export function isWithinRoot(resolved: string, root: string, sep: string = path.sep): boolean {
  return resolved === root || resolved.startsWith(root.endsWith(sep) ? root : root + sep);
}
import type { FolderPage, FolderSort } from '../../shared/artifacts/folder-page';
import { readFolders } from '../saved-folders';
import { isPhoneDeniedFile, KEPT_ON_COMPUTER } from '../phone-read-deny';

const CLAUDE_DIR = path.join(os.homedir(), '.claude');

/** The user's saved project folders — where a `../` record may be trusted. */
function savedProjectRoots(): string[] {
  return readFolders().map((f) => f.path);
}

/**
 * Where a record with a RELATIVE location (a file written through `../`) really
 * is, judged by judgeRelativeRecord against the saved project folders — or
 * null for every other record. One helper so artifacts:get and artifacts:save
 * cannot judge the same record differently (review 2026-09-23, F3). A refusal
 * never carries the location (F5).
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

/** The phone's ceiling for one read; absent on the desktop's own transport. */
export interface ReadCeiling {
  maxBytes?: number;
  /** WHY (2026-10-01 one-core R3-SEC): set by the phone's door only. A phone is refused files on the phone deny list
   *  (credentials, keys, `.git`, the app's own secrets) on the resolved path; the computer's windows never set it. */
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

/**
 * Repair legacy relative-external records before listing. The Session Drawer
 * is the only surface where an unpinned external is visible, so this is where
 * the false "no longer on disk" actually renders. Memoized per project per
 * process — the listing handlers also fire after every tracked write.
 *
 * Every other sidecar writer calls invalidateSidecarIdCache after committing
 * so the watcher's path-to-id map doesn't go stale; runSidecarMigration writes
 * too (it rewrites reclassified records' path/kind), and wiring that from
 * artifact-store.ts would import project-watcher.ts, which already imports
 * artifact-store.ts's readSidecar — a cycle. So it is done here, once for all
 * three listing paths, and only when a write actually happened.
 */
async function repairSidecar(projectRoot: string): Promise<void> {
  const migration = await runSidecarMigration(projectRoot);
  if (migration.migrated) invalidateSidecarIdCache(projectRoot);
}

/** Tracked files a session touched — the Session Drawer's list.
 *  `conversationId` (a Claude Code session's own id, resolved by the caller)
 *  also matches versions an EARLIER desktop session of the same conversation
 *  wrote — a resume runs under a new desktop id. */
export async function listSessionFiles(sessionId: string, projectRoot: string, conversationId?: string) {
  // WHY the "past:" is taken off (seen on Destin's iPhone, 2026-12-11, build 46: Session files stayed empty on a chat
  // that was not open, though colors.txt was recorded under its conversation): a chat shown but not yet continued
  // has no session, and the screen names its tab "past:<conversation id>" (renderer/state/past-chat-reader.ts). The
  // panel and the chat view ask with that tab name, which matched nothing.
  if (sessionId.startsWith('past:')) sessionId = sessionId.slice('past:'.length);
  await repairSidecar(projectRoot);
  const sidecar = await readSidecarShared(projectRoot);
  if (!sidecar || 'corrupted' in sidecar) return { ok: true, artifacts: [] };
  const result = sidecar.artifacts.filter((a) =>
    a.versions.some((v) => v.sessionId === sessionId
      // WHY also the id itself as a conversation's (Destin, 2026-12-11: "we should make the session files button
      // work" on a chat that is not open): an inactive chat has no desktop session, so the page asks with the
      // conversation's own id, which is what its versions were stamped with.
      || v.conversationId === sessionId
      || (!!conversationId && v.conversationId === conversationId))
  );
  return { ok: true, artifacts: result };
}

/**
 * The project's TRACKED artifacts (files the assistant created or edited).
 * Synth (saved-folder) projects use their canonical PATH as id and have no
 * index entry — fall back to reading the sidecar at that path so their
 * artifacts resolve too. A bogus id simply yields no sidecar.
 */
export async function listProjectFiles(projectId: string, opts?: { withCount?: boolean }) {
  const projects = await listProjects(CLAUDE_DIR);
  const p = projects.find((x) => x.id === projectId);
  const projectRoot = p ? p.path : projectId;
  await repairSidecar(projectRoot);
  const sidecar = await readSidecarShared(projectRoot);

  let tracked: any[] = [];
  if (sidecar && !('corrupted' in sidecar)) {
    // Shared predicate — see visible-artifacts.ts for the full rules.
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
 * The project folder as it exists on disk: bounded, deterministic discovery
 * (stops at nested git repos), cached. NOT pure discovery — projectAllFiles()
 * UNIONS in any tracked INTERNAL artifact that exists on disk but discovery
 * did not reach. Gated roots (home dir / drive root) return { gated: true }
 * with no scan unless opts.force. Since 2026-09-18 the Files tab browses with
 * artifacts:list-folder and calls this only for search and the type filter,
 * always with force (the "Browse anyway" screen is gone); the project hero's
 * count still calls it without force, so a home folder shows no count there.
 */
export async function listAllFiles(projectId: string, opts?: { force?: boolean }) {
  const projects = await listProjects(CLAUDE_DIR);
  const p = projects.find((x) => x.id === projectId);
  const projectRoot = p ? p.path : projectId;
  if (isGatedRoot(projectRoot) && !opts?.force) {
    return { ok: true, files: [], truncated: false, gated: true };
  }
  // The repair runs AFTER the gated-root check, so the hero count's unforced
  // call never reads or rewrites a home folder's sidecar. A search there
  // (forced) does repair it — as opening that folder's Session Drawer
  // already did, unconditionally (code review 2026-09-18, F8).
  await repairSidecar(projectRoot);
  const r = await projectAllFiles(projectRoot);
  return { ok: true, files: r.files, truncated: r.truncated };
}

/**
 * One folder of a project, from disk, one page at a time
 * (artifacts:list-folder). The project is named the way listAllFiles names it
 * (an index id, or the saved folder's path), so both transports resolve it
 * identically. No gated-root check: listing one folder costs one readdir
 * however large the tree around it, so a home folder or a whole drive browses
 * like any other project (spec 2026-09-18, Stage 1).
 */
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
  | 'outside-project'  // not inside the folder and not a tracked file
  | 'not-tracked';     // trackedOnly: not a file this folder's records name. Its own
                       // code, not the remote gate's not-allowed (which means NOTHING
                       // in the folder is shared), so the phone can say truthfully
                       // that recorded files do open (review 2026-09-11, finding 4).

export type ResolvePathResult =
  | { ok: true; artifact: ArtifactRecord }
  // `searchedNearby`/`elsewhere`: only on a computer-window `not-found` for a
  // short path, when the chat's own file folders were also searched (see
  // findBesideSessionFiles). `elsewhere` lists the absolute files found there.
  | { ok: false; error: ResolvePathError; searchedNearby?: true; elsewhere?: string[] };

/** The chat a computer window asks on behalf of — its desktop id plus, for a
 *  resumed Claude Code chat, the conversation id its earlier files carry. */
export interface NearSession { sessionId: string; conversationId?: string }

// More candidates than this are never checked on disk: a short name in a chat
// that touched hundreds of folders is better answered "not found" than with a
// burst of file-system calls on one click.
const NEARBY_CANDIDATE_CAP = 20;

/** A plain relative path's segments (`./` dropped), or null for any other kind. */
function shortPathSegments(clickedPath: string): string[] | null {
  if (/^(?:[\\/]|~|[A-Za-z]:)/.test(clickedPath)) return null;
  const segs = clickedPath.replace(/\\/g, '/').split('/').filter((s) => s !== '' && s !== '.');
  return segs.length === 0 || segs.includes('..') ? null : segs;
}

/**
 * Where else a SHORT path tapped in chat could be: the same relative path
 * placed beside the files this chat already recorded. Strings only — nothing
 * here touches the disk.
 *
 * WHY (2026-10-29, card #40): a chat starts in one folder, the assistant `cd`s
 * into another and then names a file by a path relative to where its shell
 * was ("icon6/s-bands.png"). The tap joined it to the chat's STARTING folder
 * and said no file exists. The chat's own records say where it was working:
 * a record `…/banner/icon6/finalists.png` ends in the tapped path's folder
 * part (`icon6`), so `…/banner/icon6/s-bands.png` is a candidate.
 *
 * Only plain relative paths qualify (a leading `./` is dropped): absolute,
 * `~` and `..` paths already say exactly where they mean. The folder part is
 * compared segment by segment, case-insensitively, `\` read as `/` — the
 * findBestMatch rule — so it behaves the same on Windows. Records are taken
 * newest first, so the cap keeps the folders this chat used most recently.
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

/**
 * The files that exist at nearbyCandidates for this chat. Each candidate gets
 * the read check artifacts:get applies (symlinks resolved, credential folders
 * refused) and must be a regular file. A refused or missing candidate is
 * simply left out — the answer never says WHICH, so this cannot be used to
 * learn whether a protected file exists.
 */
async function findBesideSessionFiles(
  projectRoot: string,
  clickedPath: string,
  alreadyTried: string,
  artifacts: readonly ArtifactRecord[],
  near: NearSession,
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
      if ((await fs.promises.stat(auth.realPath)).isFile()) found.push(candidate);
    } catch { /* unreadable: not offered */ }
  }
  return found;
}

/** A tracked record's comparable absolute form (lowercased on Windows), or null when it has none. */
function trackedAbsoluteForm(a: ArtifactRecord, projectRoot: string): string | null {
  const plain = trackedAbsolutePlain(a, projectRoot);
  return plain === null ? null : canonicalize(plain, null);
}

/** The same path with its real capitalisation, forward slashes and `..` resolved.
 *  WHY separate (nightly Windows failure): the "found beside your chat's files" answer is shown to the
 *  user, but it was built from the lowercased comparable form, so a Windows user saw
 *  "c:/users/me/banner/icon6/s-bands.png" with every folder name flattened. Compare with
 *  trackedAbsoluteForm; show this one. */
function trackedAbsolutePlain(a: ArtifactRecord, projectRoot: string): string | null {
  const plain = (p: string) => path.resolve(p).replace(/\\/g, '/');
  if (a.kind === 'internal') return a.path ? plain(path.join(projectRoot, a.path)) : null;
  // A legacy relative absolutePath would resolve against the process cwd —
  // never let it match anything (write-authorization.ts, isAbsoluteRecorded).
  return a.absolutePath && isAbsoluteRecorded(a.absolutePath) ? plain(a.absolutePath) : null;
}

/**
 * Which file does a path tapped in chat name? (artifacts:resolve-path)
 *
 * WHY this exists (2026-09-11, found on the owner's phone): the renderer used
 * to answer this by downloading the whole project list — 3,090 records, about
 * 1 MB, to a phone over Tailscale — and searching it; and a file discovery
 * never lists (inside a nested git repo) fell through to recording it with a
 * WRITE the phone is not allowed to make, so the phone said the file was not
 * found. One targeted question answers both.
 *
 * Order, and why:
 *  1. The tracked records (READ-ONLY sidecar copy): a tracked file keeps its
 *     id and history, and resolves even when the file is gone — the viewer
 *     already shows "no longer on disk" for those.
 *  2. `trackedOnly` stops here. The remote host passes it for a folder known
 *     only because a chat runs there: such a folder may hand out only what
 *     its chat recorded, and must not reveal whether other paths exist.
 *  3. Outside the folder → `outside-project`, decided from the strings ALONE.
 *     Looking at the file first would make this a way to ask whether any path
 *     on the computer exists.
 *  4. Inside the folder → the same symlink-resolving, in-folder, protected-path
 *     check artifacts:get applies (authorizeArtifactRead), then a stat. A file
 *     answers the exact record discovery would build for it.
 *  5. `nearSession` (computer windows only — ipc/artifacts.ts never passes it
 *     for a phone): a `not-found` short path is also looked for beside this
 *     chat's own files (findBesideSessionFiles), and the answer says so.
 */
export async function resolveArtifactPath(
  projectRoot: unknown,
  clickedPath: unknown,
  opts?: { trackedOnly?: boolean; refusePrivate?: boolean; nearSession?: NearSession },
): Promise<ResolvePathResult> {
  const answer = await resolveInFolder(projectRoot, clickedPath, opts);
  const near = opts?.nearSession;
  // Belt and braces: the phone's options (trackedOnly/refusePrivate) switch the
  // nearby search off even if a caller ever passed both.
  if (answer.ok || answer.error !== 'not-found' || !near || opts?.trackedOnly || opts?.refusePrivate) return answer;
  // Only a short path was searched for anywhere else — the renderer's message
  // claims the nearby search only when this says it ran.
  if (!shortPathSegments(clickedPath as string)) return answer;
  const root = projectRoot as string;
  const tapped = clickedPath as string;
  const sidecar = await readSidecarShared(root);
  const artifacts = sidecar && !('corrupted' in sidecar) ? sidecar.artifacts : [];
  const tried = canonicalize(path.resolve(root, tapped), null);
  const elsewhere = await findBesideSessionFiles(root, tapped, tried, artifacts, near);
  return { ok: false, error: 'not-found', searchedNearby: true, ...(elsewhere.length > 0 ? { elsewhere } : {}) };
}

async function resolveInFolder(
  projectRoot: unknown,
  clickedPath: unknown,
  opts?: { trackedOnly?: boolean; refusePrivate?: boolean },
): Promise<ResolvePathResult> {
  if (typeof projectRoot !== 'string' || projectRoot.length === 0
      || typeof clickedPath !== 'string' || clickedPath.length === 0) {
    return { ok: false, error: 'bad-request' };
  }
  // `~` means the home folder of the computer that holds the files — this
  // one. The renderer cannot expand it (and on a phone its home is not ours).
  const expanded = clickedPath === '~' || /^~[\\/]/.test(clickedPath)
    ? path.join(os.homedir(), clickedPath.slice(1))
    : clickedPath;
  const absolute = path.resolve(projectRoot, expanded);
  const target = canonicalize(absolute, null);

  const sidecar = await readSidecarShared(projectRoot);
  if (sidecar && !('corrupted' in sidecar)) {
    const matches = sidecar.artifacts.filter((a) => trackedAbsoluteForm(a, projectRoot) === target);
    // Two records can name one path (a deleted one and a re-created one): the live one wins.
    const hit = matches.find((a) => a.status !== 'deleted') ?? matches[0];
    if (hit) return { ok: true, artifact: hit };
  }
  if (opts?.trackedOnly) return { ok: false, error: 'not-tracked' };

  // Inside the folder? Decided with path.relative on the SAME string every disk
  // call below uses. WHY not canonicalize() (review 2026-09-11, finding 1): it
  // treats `\` as a separator and collapses `..` a second time, while Linux and
  // macOS treat `\` as an ordinary character — "/x\..\../<folder>/y" read as
  // inside the folder while realpath ran OUTSIDE it, and EACCES vs ENOENT there
  // answered "does that folder exist?" about folders a phone may not open.
  // (path.relative is also case-insensitive on Windows, so a folder typed in a
  // different case is not wrongly called outside there.)
  const rel = path.relative(path.resolve(projectRoot), absolute);
  const inside = rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
  if (!inside) return { ok: false, error: 'outside-project' };

  let auth: Awaited<ReturnType<typeof authorizeArtifactRead>>;
  try {
    auth = await authorizeArtifactRead(projectRoot, absolute, true);
  } catch (e: any) {
    // A path THROUGH a file (notes.md/x) — there is nothing at that path.
    if (e?.code === 'ENOTDIR') return { ok: false, error: 'not-found' };
    throw e;
  }
  if (!auth.ok) {
    if ('orphan' in auth) return { ok: false, error: 'not-found' };
    // artifact-not-found here means the RESOLVED path left the folder: a link
    // inside it pointing somewhere else.
    return { ok: false, error: auth.error === 'protected-path' ? 'protected-path' : 'outside-project' };
  }
  // WHY (2026-10-01 one-core R3-SEC): the answer carries the file's modified time and size, so a phone is not told
  // about a refused file either (checked on the resolved path, after the folder checks above).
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

/**
 * Read a text artifact. `full` opts into a BIGGER read (up to
 * FULL_READ_MAX_BYTES) for a file the pane is showing as a prefix — never an
 * unbounded one. With `maxBytes` (the phone), a file over the ceiling answers
 * too-large from `stat`, before any of the prefix logic below runs.
 */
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
    // A file the agent wrote through `../` whose record was not repaired (yet).
    // WHY judged here and not refused outright: it used to come back as
    // "no longer on disk" while the file sat right there. It opens only where
    // the repair would trust it (write-authorization.ts judgeRelativeRecord —
    // live, so a folder saved as a project a minute ago counts); otherwise
    // the answer names the real reason, never "missing" unless it is.
    // F5 (review 2026-09-23): a refusal never carries where the file is —
    // this answer also reaches remote browsers.
    const verdict = (await judgeRecordLocation(projectRoot, artifact))!;
    if (!verdict.ok) return verdict.error === 'missing' ? { ok: true, artifact, content: null, orphan: true } : verdict;
    fullPath = verdict.realPath;
    // F3: the byte viewers (images, PDFs, Office files) read by absolute path;
    // a trusted `../` record hands them the judged location, since the record
    // itself still holds a relative one until the repair rewrites it.
    trusted = { resolvedPath: canonicalize(verdict.realPath, null) };
  } else if (artifact) {
    fullPath = artifact.kind === 'internal'
      ? path.join(projectRoot, artifact.path)
      : artifact.absolutePath!;
  } else {
    // Discovered (on-disk) file: the id IS a canonical relative path. Resolve
    // it inside the project root and refuse anything that escapes (traversal
    // guard) so this can't be used to read arbitrary files.
    const resolved = path.resolve(projectRoot, artifactId);
    const root = path.resolve(projectRoot);
    if (!isWithinRoot(resolved, root)) {
      return { ok: false, error: 'artifact-not-found' };
    }
    fullPath = resolved;
  }

  // Symlink-resolve + in-root + sensitive-read policy, all on the RESOLVED
  // path (write-authorization.ts owns the logic + its tests).
  const readAuth = await authorizeArtifactRead(projectRoot, fullPath, !artifact || artifact.kind === 'internal');
  if (!readAuth.ok) {
    if ('orphan' in readAuth) return { ok: true, ...trusted, artifact: artifact ?? null, content: null, orphan: true };
    return { ok: false, error: readAuth.error };
  }
  const realPath = readAuth.realPath;
  // WHY (2026-10-01 one-core R3-SEC): a phone never reads a file on the phone deny list, wherever it sits inside a
  // known folder and however it was named (a link to a secret is caught by its resolved path).
  if (opts?.refusePrivate && await isPhoneDeniedFile(fullPath, realPath)) return { ok: false, error: KEPT_ON_COMPUTER };

  let opened: Awaited<ReturnType<typeof openRegularFile>>;
  try {
    opened = await openRegularFile(realPath);
  } catch (e: any) {
    if (e.code !== 'ENOENT') throw e;
    return { ok: true, ...trusted, artifact: artifact ?? null, content: null, orphan: true };
  }
  if (!opened) return { ok: false, error: 'not-a-file', ...trusted };
  const { fh, st } = opened;
  let content: string | null = null;
  let binary = false;
  try {
    // Size gate BEFORE reading: a multi-MB read blocks the main thread,
    // ships whole over IPC/WS, then blocks the renderer rendering it.
    // C5: a phone offered Download for a too-large trusted `../` file needs its
    // judged location — the record still holds a relative one.
    if (opts?.maxBytes !== undefined && st.size > opts.maxBytes) return { ...tooLarge(st.size, opts.maxBytes), ...trusted };

    // Over the cap we do not refuse blind. Sniff the head first: an over-cap
    // IMAGE used to get the TEXT editor's error message. Text comes back as a
    // readable prefix.
    const overCap = (win: Buffer, sizeBytes: number) => {
      const d = decideOverCapRead(win.subarray(0, 8192), win);
      return {
        ok: true, ...trusted, artifact: artifact ?? null, orphan: false,
        content: d.content, binary: d.binary, truncated: d.truncated,
        sizeBytes, mtimeMs: st.mtimeMs,
      };
    };
    const wantsFull = opts?.full === true && st.size <= FULL_READ_MAX_BYTES;
    if (st.size > EDIT_MAX_BYTES && !wantsFull) {
      // Head first, so a file that turns out to be binary is decided on 8 KB.
      const head = (await readUpTo(fh, 8192)).bytes;
      return overCap(looksBinary(head) ? head : (await readUpTo(fh, EDIT_MAX_BYTES, EDIT_MAX_BYTES)).bytes, st.size);
    }

    // WHY the limits again while reading: `st.size` is what the file was, not what it is (regular-file.ts readUpTo).
    const cap = wantsFull ? FULL_READ_MAX_BYTES : EDIT_MAX_BYTES;
    const limit = Math.min(cap, opts?.maxBytes ?? cap);
    const { bytes: buf, more } = await readUpTo(fh, limit, st.size);
    if (more) {
      const size = Math.max((await fh.stat()).size, limit + 1);
      if (opts?.maxBytes !== undefined && limit === opts.maxBytes) return { ...tooLarge(size, limit), ...trusted };
      return overCap(buf.subarray(0, EDIT_MAX_BYTES), size);
    }
    // Head-slice NUL sniff: binary bytes decoded as utf8 turn into U+FFFD
    // soup — return binary:true + null content so the renderer routes to the
    // binary fallback instead of a garbage text view.
    binary = looksBinary(buf.subarray(0, 8192));
    // WHY: a file that is not valid UTF-8 (Latin-1 / Windows-1252 text) would decode with
    // replacement characters, and saving that text would permanently overwrite the original
    // bytes. Treating it as binary keeps it read-only through the existing fallback.
    if (!binary && !isUtf8(buf)) binary = true;
    if (!binary) content = buf.toString('utf8');
  } finally {
    await fh.close();
  }
  // mtimeMs is the optimistic-concurrency token: round-trip it into
  // artifacts:save as baseMtimeMs and the save is rejected when the file
  // changed underneath. sizeBytes and truncated ride EVERY response: the
  // renderer derives editability from the size, and a `full` read must clear
  // the partial bar.
  return { ok: true, ...trusted, artifact: artifact ?? null, content, orphan: false, binary,
           truncated: false, sizeBytes: st.size, mtimeMs: st.mtimeMs };
}

/**
 * Each path in BOTH its recorded canonical form and its resolved (realpath)
 * canonical form. WHY both: the reads compare a file's REAL path against these
 * roots, and a root recorded through a symlink — macOS's /tmp → /private/tmp,
 * a home directory on another volume — would otherwise never match its own
 * files, which is exactly what turned every image and PDF refused in such a
 * project the first time realpath was applied (2026-09-10 review of T6,
 * finding 4). Unresolvable entries (a folder that is gone) keep their
 * recorded form only.
 */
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

/**
 * The user's known project roots (saved folders + central-index projects),
 * canonicalized in both forms, plus — on request — every tracked EXTERNAL
 * artifact path and manual include from each root's sidecar (a temp-dir xlsx
 * the session drawer legitimately shows lives outside every root).
 */
async function knownRoots(): Promise<string[]> {
  return [...await withRealForms([
    ...readFolders().map((f) => f.path),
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

/**
 * Is `root` one the desktop itself shows — a saved folder, an indexed project,
 * or (the caller's `extraRoots`) a live session's working folder — in either
 * its recorded or resolved form? The remote host gates every root a phone
 * names on this (technical design §8 "same roots"): the desktop's renderer only
 * ever asks about roots it was given, but a phone's payload is the phone's.
 */
export async function isKnownRoot(root: unknown, extraRoots: readonly string[] = []): Promise<boolean> {
  if (typeof root !== 'string' || root.length === 0) return false;
  const known = new Set([...await knownRoots(), ...await withRealForms(extraRoots)]);
  for (const form of await withRealForms([root])) if (known.has(form)) return true;
  return false;
}

/** A `projectId` is known when it names an indexed project, or is itself a known root (the synth-project convention). */
export async function isKnownProjectRef(projectId: unknown, extraRoots: readonly string[] = []): Promise<boolean> {
  if (typeof projectId !== 'string' || projectId.length === 0) return false;
  if ((await listProjects(CLAUDE_DIR)).some((p) => p.id === projectId)) return true;
  return isKnownRoot(projectId, extraRoots);
}

export type BytesAuthorization =
  | { ok: true; realPath: string }
  // 'no path' | 'not-allowed' | 'orphan', or the I/O error's own text.
  | { ok: false; error: string };

/**
 * May `absolutePath` be handed out as raw bytes? Resolves the path FIRST —
 * `fs.promises.realpath`, then `canonicalize`, then `evaluateBinaryRead` on
 * the result. WHY realpath (design review R2-1): canonicalize() is string
 * work and readFile follows symlinks, so a link under a project root pointing
 * at ~/.ssh/id_rsa used to pass both the denylist and the root check by its
 * own innocent name. Reads are limited to the user's project folders and
 * tracked artifacts, and well-known secret locations are refused even inside
 * those roots. Shared by read-binary on both transports and by Download.
 */
export async function authorizeBytesRead(absolutePath: unknown): Promise<BytesAuthorization> {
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
  // Saved folders and indexed projects only — never a folder known just because
  // a session runs there. A phone can start a session in any folder, and a
  // by-path read there handed out every file in it (T7 re-review, finding 1).
  // WHY (card 267 task 10, owner 2026-12-19): recordings now live in the app's own per-chat folder, which is in no project, so the sent recording card could not read its own
  // sound back. Exactly the recorder's own files (its name, one level inside a chat folder of ~/.youcoded/recordings, resolved through links) are allowed;
  // nothing else in the app's folder is. A phone reads them under its usual size ceiling.
  if (!isSensitivePath(canon) && isOwnRecordingFile(realPath, (await recordingsRootReal(os.homedir())) ?? '')) return { ok: true, realPath };
  const roots = await knownRoots();
  let verdict = evaluateBinaryRead(canon, roots, new Set());
  if (verdict === 'outside-roots') {
    // Second pass (rare): the tracked externals and manual includes.
    verdict = evaluateBinaryRead(canon, roots, await trackedExternalPaths(roots));
  }
  if (verdict !== 'allowed') return { ok: false, error: 'not-allowed' };
  return { ok: true, realPath };
}

/**
 * Read a file as base64 for the binary viewers (xlsx/docx/pdf/image). The
 * renderer can't fetch a file:// URL from the http(dev)/app(prod) origin, so
 * bytes come through the bridge — which on remote-access setups is reachable
 * from a phone, hence the authorization above.
 */
export async function readArtifactBytes(absolutePath: unknown, opts?: ReadCeiling & { raw?: boolean }) {
  try {
    const auth = await authorizeBytesRead(absolutePath);
    if (!auth.ok) return auth;
    // WHY (2026-10-01 one-core R3-SEC): the phone deny list, on the resolved path (see phone-read-deny.ts).
    if (opts?.refusePrivate && await isPhoneDeniedFile(absolutePath as string, auth.realPath)) return { ok: false, error: KEPT_ON_COMPUTER };
    // Size gate before reading — a huge file would freeze the renderer (and
    // the WS transport) long before the viewer could reject it. The phone's
    // ceiling, when given, is the smaller number.
    const limit = Math.min(opts?.maxBytes ?? READ_BINARY_MAX_BYTES, READ_BINARY_MAX_BYTES);
    const opened = await openRegularFile(auth.realPath);
    if (!opened) return { ok: false, error: 'not-a-file' };
    const { fh, st } = opened;
    try {
      if (st.size > limit) return tooLarge(st.size, limit);
      const { bytes: buf, more } = await readUpTo(fh, limit, st.size);
      if (more) return tooLarge(Math.max((await fh.stat()).size, limit + 1), limit);
      // WHY raw (2026-12-21): base64 of a multi-MB picture is a synchronous encode on this (the engine's) thread, and the
      // window then decodes it with a character loop. Electron's bridge carries bytes as-is, so a computer window that asks
      // for `raw` gets them with neither step. A phone's bridge is JSON, so it always gets base64 (the door never sets raw).
      // `mtimeMs` + `size` let a preview cache tell an overwritten file from the one it already shrank (image-thumbs.ts).
      // WHY the size read, not the stat's (merge): the file is read through the opened handle, so its bytes are what was sent.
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

/** Project-wide content search (ripgrep in main). */
export async function searchArtifactContent(projectRoot: unknown, query: unknown, opts?: { refusePrivate?: boolean }) {
  if (typeof projectRoot !== 'string' || projectRoot.length === 0 || typeof query !== 'string') {
    return Promise.resolve({ ok: false, hits: [], truncated: false, error: 'projectRoot and query are required' });
  }
  // WHY (2026-10-01 one-core R3-SEC review): the globs only skip denied names BELOW the search root; a root that is itself
  // a .ssh or .git folder (or inside one) would have every file under it searched. Refused for a phone.
  if (opts?.refusePrivate && await isPhoneDeniedFile(projectRoot)) {
    return { ok: false, hits: [], truncated: false, error: 'This folder is kept on the computer and isn’t available over remote access.' };
  }
  return searchProjectContent(projectRoot, query, opts);
}

/**
 * Batch-check whether each requested artifact's resolved path still exists on
 * disk, so the renderer can mark "file not on disk" artifacts as deleted
 * without mutating the sidecar. Internal artifacts resolve to projectRoot/path;
 * external artifacts to absolutePath.
 */
export async function checkArtifactExistence(projectRoot: string, artifactIds: string[]) {
  if (!projectRoot || !Array.isArray(artifactIds) || artifactIds.length === 0) {
    return { ok: true, missingIds: [] as string[] };
  }
  const sidecar = await readSidecarShared(projectRoot);
  if (!sidecar || 'corrupted' in sidecar) return { ok: true, missingIds: [] as string[] };
  // Only the requested ids are indexed (the old Map over every record built ~24k entry arrays per call).
  const wanted = new Set(artifactIds);
  const byId = new Map<string, (typeof sidecar.artifacts)[number]>();
  for (const a of sidecar.artifacts) if (wanted.has(a.id)) byId.set(a.id, a);
  // WHY a probe + bounded concurrency (2026-10-22 freeze hunt): see exists-probe.ts.
  const probe = createExistsProbe();
  const results = await mapLimit(
    artifactIds,
    32,
    async (id) => {
      const a = byId.get(id);
      if (!a) return id; // unknown id treated as missing
      // A corrupt record (relative absolutePath) resolves against the PROCESS
      // cwd here, which cuts both ways: it reports an in-project file as
      // missing AND would report an artifact as present if a same-named file
      // happens to sit in the process cwd — so a relative external is missing.
      const fullPath = a.kind === 'internal'
        ? path.join(projectRoot, a.path)
        : a.absolutePath;
      if (!fullPath) return id;
      if (a.kind !== 'internal' && !isAbsoluteRecorded(fullPath)) {
        // A `../` record: resolved against the project (never the process
        // cwd). WHY: marking it missing drew an existing file as deleted; now
        // only a file genuinely absent is, and opening a refused one says why.
        const verdict = await judgeRelativeRecord(projectRoot, fullPath, savedProjectRoots());
        return !verdict.ok && verdict.reason === 'missing' ? id : null;
      }
      return (await probe.exists(fullPath)) ? null : id;
    }
  );
  return { ok: true, missingIds: results.filter((x): x is string => x !== null) };
}
