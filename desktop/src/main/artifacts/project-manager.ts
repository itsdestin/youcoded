import { promises as fs } from 'fs';
import { existsSync } from 'fs';
import { join, basename } from 'path';
import { canonicalize } from '../../shared/artifacts/canonicalize';
import { newProjectId } from '../../shared/artifacts/ulid';
import { readSidecarShared } from './artifact-store';
import { sweepStaleTmp } from './cas-write';
import { readIndex, upsertProject } from './central-index';
import { CentralIndexProject } from '../../shared/artifacts/types';

export interface EnsureProjectResult {
  project: CentralIndexProject;
  created: boolean;
}

export async function ensureProject(
  claudeDir: string,
  projectRoot: string,
  sessionId: string
): Promise<EnsureProjectResult> {
  const canonicalRoot = canonicalize(projectRoot, null);
  const now = new Date().toISOString();
  const idx = await readIndex(claudeDir);
  const existing = idx.projects.find((p) => p.path === canonicalRoot);

  if (existing) {
    const updated: CentralIndexProject = { ...existing, lastSession: sessionId, lastIndexed: now };
    await upsertProject(claudeDir, updated);
    return { project: updated, created: false };
  }

  const sidecar = await readSidecarShared(projectRoot);
  let projectId: string;
  let name: string;
  if (sidecar && 'projectId' in sidecar) {
    projectId = sidecar.projectId;
    name = sidecar.name;
    // A folder copied with its .youcoded carries the original's id. If the original still exists this is a copy, so it
    // gets a fresh id.
    const owner = idx.projects.find((p) => p.id === projectId);
    if (owner && owner.path !== canonicalRoot) {
      const ownerStillThere = await fs.access(owner.path).then(() => true, () => false);
      if (ownerStillThere) projectId = newProjectId();
    }
  } else {
    projectId = newProjectId();
    name = basename(projectRoot);
  }

  const project: CentralIndexProject = {
    id: projectId,
    name,
    path: canonicalRoot,
    lastIndexed: now,
    lastSession: sessionId,
    contentTypes: ['artifacts'],
    stats: { artifactCount: 0 },
  };
  await upsertProject(claudeDir, project);
  return { project, created: true };
}

/**
 * Coalesced forms for the APPEND_VERSION hot path: a replayed transcript calls ~1,000 times at once and both helpers
 * take locks or read files. lastSession/lastIndexed may lag by the TTL.
 */
const ENSURE_PROJECT_TTL_MS = 30_000;
const GIT_TREATMENT_TTL_MS = 60_000;
interface Memo<T> { at: number; value: Promise<T>; }
const ensureProjectMemo = new Map<string, Memo<EnsureProjectResult>>();
const gitTreatmentMemo = new Map<string, Memo<void>>();

function memoized<T>(
  cache: Map<string, Memo<T>>,
  key: string,
  ttlMs: number,
  now: number,
  compute: () => Promise<T>
): Promise<T> {
  const hit = cache.get(key);
  if (hit && now - hit.at < ttlMs) return hit.value;
  const value = compute();
  const entry: Memo<T> = { at: now, value };
  cache.set(key, entry);
  // A rejection is not cached.
  value.catch(() => { if (cache.get(key) === entry) cache.delete(key); });
  return value;
}

export function ensureProjectCoalesced(
  claudeDir: string,
  projectRoot: string,
  sessionId: string,
  now: number = Date.now()
): Promise<EnsureProjectResult> {
  return memoized(
    ensureProjectMemo,
    `${claudeDir}\0${projectRoot}\0${sessionId}`,
    ENSURE_PROJECT_TTL_MS,
    now,
    () => ensureProject(claudeDir, projectRoot, sessionId)
  );
}

export function applyGitTreatmentCoalesced(projectRoot: string, now: number = Date.now()): Promise<void> {
  return memoized(gitTreatmentMemo, projectRoot, GIT_TREATMENT_TTL_MS, now, () => applyGitTreatment(projectRoot));
}

/** Test only. */
export function resetProjectMemosForTests(): void {
  ensureProjectMemo.clear();
  gitTreatmentMemo.clear();
}

export async function applyGitTreatment(projectRoot: string): Promise<void> {
  if (!existsSync(join(projectRoot, '.git'))) return;
  const gitignorePath = join(projectRoot, '.gitignore');
  let current = '';
  try {
    current = await fs.readFile(gitignorePath, 'utf8');
  } catch (e: any) {
    if (e.code !== 'ENOENT') throw e;
  }
  if (/^\.youcoded\/?\s*$/m.test(current)) return;
  const next = (current && !current.endsWith('\n') ? current + '\n' : current) + '.youcoded/\n';
  // Lands in the user's project: sweep orphans and unlink on failure, or junk tmp files linger.
  await sweepStaleTmp(projectRoot, '.gitignore');
  const tmpPath = `${gitignorePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fs.writeFile(tmpPath, next, 'utf8');
    await fs.rename(tmpPath, gitignorePath);
  } catch (e) {
    try { await fs.unlink(tmpPath); } catch { /* already gone */ }
    throw e;
  }
}
