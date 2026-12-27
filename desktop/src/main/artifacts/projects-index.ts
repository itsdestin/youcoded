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
import { readSavedList, homeIsAppPrivate, withoutPrivateHome, type SavedFolder } from '../saved-folders';
import { isRemovedFromLists } from '../folders-service';
import { getManagedRoots } from '../sync-spaces/service';
import { listPastSessions } from '../session-browser';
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

export async function listProjectsIndex(opts?: { withCounts?: boolean }): Promise<{ ok: true; projects: any[] }> {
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

  // Global session scan, so only on request.
  let convBySlug: Map<string, number> | null = null;
  if (opts?.withCounts) {
    const sessions = await listPastSessions();
    convBySlug = new Map();
    for (const s of sessions) convBySlug.set(s.projectSlug, (convBySlug.get(s.projectSlug) ?? 0) + 1);
  }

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
      artifactCount = await countArtifacts(p.path);
      const allFiles = await countAllFiles(p.path);
      if (allFiles !== null) {
        fileCount = allFiles.count;
        fileCountTruncated = allFiles.truncated || undefined;
      } else filesUncounted = true;
      conversationCount = 0;
      for (const slug of await projectChatSlugs(p.path)) conversationCount += convBySlug!.get(slug) ?? 0;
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

// MESH-STANDIN(P1): a project row's file and chat counts, as told to the person's other devices.
export async function countsForPeer(_folder: string): Promise<{ files: number; more?: true; chats: number } | undefined> { return undefined; }
