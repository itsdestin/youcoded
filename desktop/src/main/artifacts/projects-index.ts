// Shared by the Electron IPC and remote server so the two cannot drift.

import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { readSidecarShared } from './artifact-store';
import { createExistsProbe } from './exists-probe';
import { mapLimit } from '../map-limit';
import { listProjects } from './central-index';
import { buildSavedFolderProjects } from './saved-folder-projects';
import { trackedArtifacts } from './visible-artifacts';
import { isAbsoluteRecorded } from './write-authorization';
import { discoverProjectFiles, discoveredFileRecord } from './project-file-discovery';
import { canonicalize } from '../../shared/artifacts/canonicalize';
import { readSavedList, homeIsAppPrivate, withoutPrivateHome, pathKey, type SavedFolder } from '../saved-folders';
import { folderUsedAt, isRemovedFromLists } from '../folders-service';
import { getManagedRoots } from '../sync-spaces/service';
import { pastChatsByProject } from '../mesh-lists';
import { projectChatSlugs } from '../project-conversations';
import { importedChatCount } from '../chat-import/run-import';

const CLAUDE_DIR = path.join(os.homedir(), '.claude');

// Tracked artifacts still on disk, without discovery (project switcher hint).
export async function countArtifacts(projectRoot: string): Promise<number> {
  const sidecar = await readSidecarShared(projectRoot);
  if (!sidecar || 'corrupted' in sidecar) return 0;
  const visible = trackedArtifacts(sidecar.artifacts as any[], sidecar.manualIncludes, sidecar.manualExcludes, projectRoot)
    .filter((a: any) => a.status !== 'deleted');
  // Drop files deleted from disk, via the cheap probe (exists-probe.ts).
  const probe = createExistsProbe();
  const alive = await mapLimit(visible, 32, async (a: any) => {
    const full = a.kind === 'internal' ? path.join(projectRoot, a.path) : a.absolutePath;
    // A null path would make isAbsoluteRecorded throw, and a relative one would resolve against the process cwd.
    if (a.kind !== 'internal' && (full == null || !isAbsoluteRecorded(full))) return false;
    return probe.exists(full);
  });
  return alive.filter(Boolean).length;
}

// Discovery UNION tracked files it missed, so "all files" is always a superset of artifacts.
export async function projectAllFiles(projectRoot: string, opts?: { countOnly?: boolean }): Promise<{ files: any[]; truncated: boolean }> {
  let scan: { files: any[]; truncated: boolean };
  try { scan = await discoverProjectFiles(projectRoot, opts); }
  catch { scan = { files: [], truncated: false }; }
  const seen = new Set(scan.files.map((f: any) => f.path));
  const sidecar = await readSidecarShared(projectRoot);
  const extra: any[] = [];
  if (sidecar && !('corrupted' in sidecar)) {
    const candidates = sidecar.artifacts.filter((a) => {
      if (a.kind !== 'internal' || a.status === 'deleted') return false;
      return !seen.has(canonicalize(a.path, projectRoot));
    });
    const alive = await createExistsProbe().existsAll(candidates.map((a) => path.join(projectRoot, a.path)));
    candidates.forEach((a, i) => {
      if (!alive[i]) return;
      const rel = canonicalize(a.path, projectRoot);
      if (seen.has(rel)) return; // two sidecar entries can canonicalize to one path
      seen.add(rel);
      extra.push(discoveredFileRecord(rel, a.lastModified ?? ''));
    });
  }
  return { files: [...scan.files, ...extra], truncated: scan.truncated };
}

// Home or a drive root: discovery always hits its caps there, so counts would be arbitrary.
export function isGatedRoot(projectRoot: string): boolean {
  const canon = canonicalize(projectRoot, null);
  if (canon === canonicalize(os.homedir(), null)) return true;
  return /^[a-z]:?$/.test(canon) || canon === '/' || /^[a-z]:\/$/.test(canon);
}

async function countAllFiles(projectRoot: string): Promise<{ count: number; truncated: boolean } | null> {
  if (isGatedRoot(projectRoot)) return null; // gated — no scan, no fake number
  try {
    const r = await projectAllFiles(projectRoot, { countOnly: true });
    return { count: r.files.length, truncated: r.truncated };
  } catch { return { count: 0, truncated: false }; }
}

async function chatsBySlug(visit: boolean): Promise<Map<string, number>> {
  const by = new Map<string, number>();
  for (const { slug } of await pastChatsByProject(visit)) by.set(slug, (by.get(slug) ?? 0) + 1);
  return by;
}

/** The numbers on a project's row. One function for this device's own list and for what it tells the person's other devices, so the two cannot disagree. */
async function folderCounts(folder: string, chats: Map<string, number>): Promise<{ artifactCount: number; fileCount?: number; fileCountTruncated?: true; conversationCount: number }> {
  const artifactCount = await countArtifacts(folder);
  const all = await countAllFiles(folder);
  let conversationCount = 0;
  for (const slug of await projectChatSlugs(folder)) conversationCount += chats.get(slug) ?? 0;
  return { artifactCount, ...(all ? { fileCount: all.count } : {}), ...(all?.truncated ? { fileCountTruncated: true as const } : {}), conversationCount };
}

export interface RowCounts { files: number; more?: true; chats: number }
/** How old a remembered count may be before it is worked out again. */
const COUNTS_FRESH_MS = 60_000;
/** How long another device's question waits for a first count; it gives up on the whole list after 6 s. */
const COUNTS_WAIT_MS = 2_000;
const counted = new Map<string, { at: number; value?: RowCounts; working?: Promise<void> }>();
let chatScan: { at: number; scan: Promise<Map<string, number>> } | null = null;

/** The row's numbers for another device. Answers from memory and counts again behind it; `undefined` while the first count is still running. */
export async function countsForPeer(folder: string): Promise<RowCounts | undefined> {
  const now = Date.now();
  const entry = counted.get(folder) ?? { at: 0 };
  counted.set(folder, entry);
  if (!entry.working && now - entry.at >= COUNTS_FRESH_MS) {
    // one look through the past chats serves every folder asked about together
    if (!chatScan || now - chatScan.at >= COUNTS_FRESH_MS) chatScan = { at: now, scan: chatsBySlug(false) };
    entry.working = chatScan.scan.then((chats) => folderCounts(folder, chats)).then((c) => {
      entry.value = { files: c.fileCount ?? c.artifactCount, ...(c.fileCountTruncated ? { more: true as const } : {}), chats: c.conversationCount };
      entry.at = Date.now();
    }).catch(() => { chatScan = null; /* benign: no numbers this time, the other device shows the size */ }).finally(() => { entry.working = undefined; });
  }
  if (!entry.value && entry.working) {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([entry.working, new Promise<void>((done) => { timer = setTimeout(done, COUNTS_WAIT_MS); })]);
    clearTimeout(timer);
  }
  return entry.value;
}

export async function listProjectsIndex(opts?: { withCounts?: boolean }, visit = false): Promise<{ ok: true; projects: any[] }> {
  let stored: SavedFolder[] | undefined;
  try { stored = readSavedList(); } catch { /* benign: unreadable right now, so shown as on first use; nothing is written */ }
  let saved: SavedFolder[] = stored ?? [];
  if (!stored && !homeIsAppPrivate()) {
    // Same first-use seed as the folder picker.
    saved = [{ path: os.homedir(), nickname: 'Home', addedAt: Date.now() }];
  }
  // The phone never shows its app-private home.
  saved = withoutPrivateHome(saved);
  // Managed sync projects may be in neither the saved folders nor the index. Appended last so a saved entry (and its
  // nickname) wins.
  const managed = getManagedRoots()?.listProjects() ?? [];
  for (const p of managed) saved.push({ path: p.path, nickname: p.name, addedAt: 0 });
  const savedOnly = saved;
  saved = saved.filter((f) => !isRemovedFromLists(f.path, savedOnly));
  const indexProjects = await listProjects(CLAUDE_DIR);
  const projects = buildSavedFolderProjects(saved, indexProjects);
  const used = folderUsedAt(savedOnly);

  // Global session scan, so only on request.
  const convBySlug = opts?.withCounts ? await chatsBySlug(visit) : null;

  // The stored artifactCount is stale; count live.
  const computed = await Promise.all(projects.map(async (p) => {
    let artifactCount: number;
    let fileCount: number | undefined;
    let fileCountTruncated: boolean | undefined;
    let conversationCount: number | undefined;
    let filesUncounted: boolean | undefined;
    let imported: number | undefined;
    if (opts?.withCounts) {
      imported = await importedChatCount(p.path);
      ({ artifactCount, fileCount, fileCountTruncated, conversationCount } = await folderCounts(p.path, convBySlug!));
      filesUncounted = fileCount === undefined || undefined;
    } else {
      // Fast path: no disk scan or existence check.
      const sidecar = await readSidecarShared(p.path);
      let trackedCount = 0;
      if (sidecar && !('corrupted' in sidecar)) {
        trackedCount = trackedArtifacts(sidecar.artifacts as any[], sidecar.manualIncludes, sidecar.manualExcludes, p.path)
          .filter((a: any) => a.status !== 'deleted').length;
      }
      artifactCount = trackedCount;
    }

    // So the switcher can show that a saved folder is missing.
    const missing = await fs.promises.access(p.path).then(() => false, () => true);
    return {
      ...p,
      ...(used.has(pathKey(p.path)) ? { usedAt: used.get(pathKey(p.path)) } : {}),
      ...(missing ? { missing: true } : {}),
      stats: { ...p.stats, artifactCount },
      ...(fileCount !== undefined ? { fileCount } : {}),
      ...(fileCountTruncated ? { fileCountTruncated } : {}),
      ...(conversationCount !== undefined ? { conversationCount } : {}),
      ...(filesUncounted ? { filesUncounted } : {}),
      ...(imported ? { importedChatCount: imported } : {}),
    };
  }));
  return { ok: true, projects: computed };
}
