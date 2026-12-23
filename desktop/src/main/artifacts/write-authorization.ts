// Resolve-and-authorize for artifacts get/save; policy is in editable-path-policy.ts. Everything is judged on the
// realpath, or a link inside the project (or Windows casing) would dodge the deny list.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { canonicalize } from '../../shared/artifacts/canonicalize';
import { editTier, protectedReadPath, privateForRecordTrust } from '../../shared/artifacts/editable-path-policy';

export type ReadResolution =
  | { ok: true; realPath: string }
  | { ok: false; error: 'artifact-not-found' | 'protected-path' }
  | { ok: false; orphan: true };

export type WriteResolution =
  | { ok: true; realPath: string }
  // `folderMissing`: the folder the file was in is not there, so the editor can say that.
  | { ok: false; error: 'artifact-not-found'; folderMissing?: boolean }
  | { ok: false; error: 'protected-path' | 'needs-confirm'; path: string }
  | { ok: false; error: 'conflict' };

/**
 * A relative recorded path (old records) would resolve against the PROCESS cwd and hit files outside the project, so
 * every site that does fs work on a record's path checks this. isAbsolute is platform-correct on purpose.
 */
export function isAbsoluteRecorded(p: string): boolean {
  return path.isAbsolute(p);
}

/** 'unreadable' carries the filesystem's error code, never a guess. */
export type RelativeRecordVerdict =
  | { ok: true; realPath: string }
  | { ok: false; reason: 'missing' | 'protected-path' | 'outside-projects' | 'not-in-home-project' }
  | { ok: false; reason: 'unreadable'; code: string };

/** Only a folder strictly inside home may vouch: a saved home folder would otherwise trust every credential file in it. */
async function vouchingRoot(root: string, realHome: string | null): Promise<string | null> {
  if (!root || !realHome) return null;
  const realRoot = await fs.promises.realpath(path.resolve(root)).catch(() => null);
  if (!realRoot) return null;
  return realRoot.startsWith(realHome + path.sep) ? realRoot : null;
}

/**
 * May a RELATIVE external record (written via ../) be trusted? The sidecar travels with a copied folder and can be
 * planted, so only if the realpath is inside the project or a vouching saved folder AND privateForRecordTrust allows
 * it. Resolved against the project root, never cwd.
 */
export async function judgeRelativeRecord(
  projectRoot: string,
  recordedPath: string,
  allowedRoots: string[],
  home: string = os.homedir(),
): Promise<RelativeRecordVerdict> {
  let realPath: string;
  try {
    realPath = await fs.promises.realpath(path.resolve(projectRoot, recordedPath));
  } catch (e: any) {
    if (e?.code === 'ENOENT' || e?.code === 'ENOTDIR') return { ok: false, reason: 'missing' };
    // Not "missing": report the code only (a message can carry the path).
    return { ok: false, reason: 'unreadable', code: typeof e?.code === 'string' ? e.code : 'unknown' };
  }
  // Before the root test: a secret is private wherever it sits.
  if (privateForRecordTrust(canonicalize(realPath, null))) return { ok: false, reason: 'protected-path' };
  const realHome = await fs.promises.realpath(home).catch(() => null);
  const roots = [...new Set([projectRoot, ...allowedRoots])];
  for (const root of roots) {
    const r = await vouchingRoot(root, realHome);
    if (r && (realPath === r || realPath.startsWith(r + path.sep))) return { ok: true, realPath };
  }
  // A project not below home is refused by design; "outside your project folders" would be false.
  for (const root of roots) {
    if (root && await inRealRoot(root, realPath)) return { ok: false, reason: 'not-in-home-project' };
  }
  return { ok: false, reason: 'outside-projects' };
}

async function inRealRoot(projectRoot: string, realPath: string): Promise<boolean> {
  const realRoot = await fs.promises.realpath(path.resolve(projectRoot)).catch(() => null);
  if (!realRoot) return false;
  // A filesystem root already ends in the separator.
  return realPath === realRoot || realPath.startsWith(realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep);
}

/** mustStayInRoot: discovered and internal files. Tracked externals rely on the protected-read check. */
export async function authorizeArtifactRead(
  projectRoot: string,
  fullPath: string,
  mustStayInRoot: boolean
): Promise<ReadResolution> {
  // Corrupt record: do not let realpath use the process cwd.
  if (!isAbsoluteRecorded(fullPath)) return { ok: false, orphan: true };

  let realPath: string;
  try {
    realPath = await fs.promises.realpath(fullPath);
  } catch (e: any) {
    if (e.code !== 'ENOENT') throw e;
    return { ok: false, orphan: true };
  }
  if (mustStayInRoot && !(await inRealRoot(projectRoot, realPath))) {
    return { ok: false, error: 'artifact-not-found' };
  }
  // Minus dotenv: .env stays viewable because it is confirm-tier editable.
  if (protectedReadPath(canonicalize(realPath, null))) {
    return { ok: false, error: 'protected-path' };
  }
  return { ok: true, realPath };
}

/** Order: realpath (parent's if the file was deleted, so saving recreates it), in-root, tier policy, concurrency token. */
export async function authorizeArtifactWrite(args: {
  projectRoot: string;
  fullPath: string;
  mustStayInRoot: boolean;
  baseMtimeMs?: number;
  confirmed?: boolean;
}): Promise<WriteResolution> {
  const { projectRoot, fullPath, mustStayInRoot, baseMtimeMs, confirmed } = args;

  // Corrupt record: the parent fallback would create a stray file in the process cwd.
  if (!isAbsoluteRecorded(fullPath)) return { ok: false, error: 'artifact-not-found' };

  let realPath: string;
  try {
    realPath = await fs.promises.realpath(fullPath);
  } catch (e: any) {
    if (e.code !== 'ENOENT') throw e;
    try {
      realPath = path.join(await fs.promises.realpath(path.dirname(fullPath)), path.basename(fullPath));
    } catch (parent: any) {
      return { ok: false, error: 'artifact-not-found', ...(parent?.code === 'ENOENT' || parent?.code === 'ENOTDIR' ? { folderMissing: true } : {}) };
    }
  }
  if (mustStayInRoot && !(await inRealRoot(projectRoot, realPath))) {
    return { ok: false, error: 'artifact-not-found' };
  }

  // 'denied' is the boundary; 'needs-confirm' requires the caller to say it showed the dialog.
  const canon = canonicalize(realPath, null);
  const tier = editTier(canon);
  if (tier === 'denied') return { ok: false, error: 'protected-path', path: canon };
  if (tier === 'needs-confirm' && !confirmed) return { ok: false, error: 'needs-confirm', path: canon };

  // Someone wrote since the draft's base. A deleted file falls through: saving keeps the draft.
  if (typeof baseMtimeMs === 'number') {
    try {
      const cur = await fs.promises.stat(realPath);
      if (cur.mtimeMs !== baseMtimeMs) return { ok: false, error: 'conflict' };
    } catch (e: any) {
      if (e.code !== 'ENOENT') throw e;
    }
  }
  return { ok: true, realPath };
}
