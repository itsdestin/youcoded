import { promises as fs } from 'fs';
import { join } from 'path';
import {
  CentralIndex, CentralIndexProject, INDEX_SCHEMA_VERSION,
} from '../../shared/artifacts/types';
import { mutateFileUnderLock } from './cas-write';
import { isRecord, parseStoreText } from '../store-file';

const INDEX_FILE = 'youcoded-projects-index.json';

const MAX_RETRIES = 5;

const isIndex = (v: unknown): boolean => isRecord(v) && Array.isArray(v.projects);

// A damaged index is kept aside (the usual notice says so) and started fresh: it only lists projects, and rethrowing
// would break Projects and file tracking on every later open.
function parseIndex(path: string, raw: string | null): CentralIndex {
  return parseStoreText<CentralIndex>(path, raw, isIndex) ?? { $schema: INDEX_SCHEMA_VERSION, projects: [] };
}

export async function readIndex(claudeDir: string): Promise<CentralIndex> {
  const path = join(claudeDir, INDEX_FILE);
  try {
    const raw = await fs.readFile(path, 'utf8');
    return parseIndex(path, raw);
  } catch (e: any) {
    if (e.code === 'ENOENT') {
      return parseIndex(path, null);
    }
    throw e;
  }
}

// The index has no version field, so the whole read-modify-write runs inside the file lock.
async function mutateIndex(
  claudeDir: string,
  mutate: (idx: CentralIndex) => void
): Promise<void> {
  const path = join(claudeDir, INDEX_FILE);
  for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
    const ok = await mutateFileUnderLock(path, (raw) => {
      const idx = parseIndex(path, raw);
      mutate(idx);
      return JSON.stringify(idx, null, 2);
    });
    if (ok) return;
  }
  throw new Error(`central-index: could not acquire lock for ${path}`);
}

export async function upsertProject(
  claudeDir: string,
  project: CentralIndexProject
): Promise<void> {
  await mutateIndex(claudeDir, (idx) => {
    const i = idx.projects.findIndex((p) => p.id === project.id);
    if (i >= 0) idx.projects[i] = project;
    else idx.projects.push(project);
  });
}

export async function removeProject(claudeDir: string, projectId: string): Promise<void> {
  await mutateIndex(claudeDir, (idx) => {
    idx.projects = idx.projects.filter((p) => p.id !== projectId);
  });
}

export async function listProjects(claudeDir: string): Promise<CentralIndexProject[]> {
  const idx = await readIndex(claudeDir);
  return idx.projects;
}

/** For a MOVED project folder: keeps the entry's id and stats so artifact history follows it. */
export async function remapProjectPath(
  claudeDir: string,
  oldCanonicalPath: string,
  newCanonicalPath: string,
  newName?: string
): Promise<void> {
  await mutateIndex(claudeDir, (idx) => {
    const p = idx.projects.find((x) => x.path === oldCanonicalPath);
    if (!p) return;
    // Never two entries on one path.
    idx.projects = idx.projects.filter((x) => x === p || x.path !== newCanonicalPath);
    p.path = newCanonicalPath;
    if (newName) p.name = newName;
  });
}
