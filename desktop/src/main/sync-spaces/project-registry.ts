// desktop/src/main/sync-spaces/project-registry.ts
// Per-project registry for cross-device discovery, rename and stop: one JSON file per project
// under Personal/ProjectSync (never under `.youcoded/`, which does not sync).
//
// Merge: state is monotonic (`stopped` dominates, so a stale device can't un-stop; no Resume);
// displayName is last-writer-wins by updatedAt; description by its OWN clock.
// FOLD-ON-READ IS LOAD-BEARING: remote-wins can leave the loser canonical, resurrecting a
// stopped project. In memory only; copy files stay.
import fs from 'fs';
import path from 'path';
import { mapLimit } from '../map-limit';
import { mutateFileUnderLock } from '../artifacts/cas-write';
import { laterOf, isConflictCopyName, extractConflictBase } from '../conversations/store-core';
import { validateSyncName } from './guards';
import { PROJECT_DESCRIPTION_MAX } from '../../shared/artifacts/types';
import { atomicWrite, atomicWriteSync } from '../atomic-write';

export const PROJECT_REGISTRY_SCHEMA = 1;

export type ProjectState = 'active' | 'stopped';

export interface ProjectRegistryEntry {
  schemaVersion: number;
  name: string;        // folder name under ~/YouCoded/Projects/ — the immutable sync identity
  repoName: string;    // repoNameForSpace(name) — deterministic, identical on every device
  displayName: string; // synced, user-visible label; defaults to name
  state: ProjectState; // 'stopped' is a tombstone
  updatedAt: number;   // ms epoch — last-writer-wins for displayName
  // Its OWN clock: with a shared one, a description write would silently revert a rename.
  description: string | null;
  descriptionUpdatedAt: number; // ms epoch — last-writer-wins for description
}

function registryDir(personalRoot: string): string {
  return path.join(personalRoot, 'ProjectSync');
}

// `name` becomes a filename: reuse the create/import validator so it can't drift looser.
const isSafeName = (s: string): boolean => validateSyncName(s) === null;

function parseEntry(json: string): ProjectRegistryEntry | null {
  let raw: any;
  try { raw = JSON.parse(json); } catch { return null; }
  if (!raw || typeof raw !== 'object') return null;
  if (raw.schemaVersion !== PROJECT_REGISTRY_SCHEMA) return null;
  if (typeof raw.name !== 'string' || !isSafeName(raw.name)) return null;
  if (typeof raw.repoName !== 'string' || !raw.repoName) return null;
  return {
    schemaVersion: PROJECT_REGISTRY_SCHEMA,
    name: raw.name,
    repoName: raw.repoName,
    displayName: typeof raw.displayName === 'string' && raw.displayName ? raw.displayName : raw.name,
    state: raw.state === 'stopped' ? 'stopped' : 'active',
    updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
    // Not schema-gated: bumping the schema would make builds reject each other's records.
    description: typeof raw.description === 'string' && raw.description.trim()
      ? raw.description.trim().slice(0, PROJECT_DESCRIPTION_MAX)
      : null,
    descriptionUpdatedAt: typeof raw.descriptionUpdatedAt === 'number' && Number.isFinite(raw.descriptionUpdatedAt)
      ? raw.descriptionUpdatedAt
      : 0,
  };
}

// PURE, commutative + associative, so any copy order converges. TRAP: `laterOf` breaks an
// equal-clock tie on JSON.stringify of what it is given, so give each dimension a wrapper with
// ONLY its own value. A whole entry makes the result depend on readdir order. Pinned by
// sync-spaces-project-registry.test.ts → "converges on the same record for every fold order".
export function mergeProjectEntries(a: ProjectRegistryEntry, b: ProjectRegistryEntry): ProjectRegistryEntry {
  const state: ProjectState = a.state === 'stopped' || b.state === 'stopped' ? 'stopped' : 'active';
  const newer = laterOf(a, b, a.updatedAt, b.updatedAt); // displayName LWW, content-tiebroken
  // {v, at}: see the trap above.
  const descPick = laterOf(
    { v: a.description, at: a.descriptionUpdatedAt },
    { v: b.description, at: b.descriptionUpdatedAt },
    a.descriptionUpdatedAt, b.descriptionUpdatedAt,
  );
  return {
    schemaVersion: PROJECT_REGISTRY_SCHEMA,
    name: newer.name,
    repoName: newer.repoName,
    displayName: newer.displayName,
    state,
    updatedAt: Math.max(a.updatedAt, b.updatedAt),
    description: descPick.v,
    descriptionUpdatedAt: Math.max(a.descriptionUpdatedAt, b.descriptionUpdatedAt),
  };
}

function foldProjectEntries(entries: ProjectRegistryEntry[]): ProjectRegistryEntry {
  return entries.reduce((acc, e) => mergeProjectEntries(acc, e));
}

// Which record a file belongs to. A folder name may itself contain " (from …)" (e.g. "Recipes
// (from Grandma)"), so a file named for its own content is canonical, BEFORE the
// conflict-copy regex. null for a file matching neither.
function canonicalBaseFor(fileName: string, entry: ProjectRegistryEntry): string | null {
  if (`${entry.name}.json` === fileName) return fileName; // its own canonical — wins
  if (isConflictCopyName(fileName)) {
    const cb = extractConflictBase(fileName);
    if (cb && `${entry.name}.json` === cb) return cb;      // a real transport copy of this record
  }
  return null;
}

/** Read + fold every record, skipping corrupt files (conflict copies fold in memory). */
export async function readProjectRegistry(personalRoot: string): Promise<ProjectRegistryEntry[]> {
  const dir = registryDir(personalRoot);
  let names: string[];
  try { names = await fs.promises.readdir(dir); } catch { return []; }
  // Async + bounded: polled with status, and a stalled disk froze the main thread. Order kept.
  const parsed = await mapLimit(names.filter((n) => n.endsWith('.json')), 8, async (n) => {
    const full = path.join(dir, n);
    let e: ProjectRegistryEntry | null = null;
    try { if ((await fs.promises.lstat(full)).isFile()) e = parseEntry(await fs.promises.readFile(full, 'utf8')); }
    catch { /* corrupt/vanished — skip */ }
    return { n, e };
  });
  const groups = new Map<string, ProjectRegistryEntry[]>();
  for (const { n, e } of parsed) {
    if (!e) continue;
    const base = canonicalBaseFor(n, e);
    if (!base) continue;
    const arr = groups.get(base) ?? [];
    arr.push(e);
    groups.set(base, arr);
  }
  const out: ProjectRegistryEntry[] = [];
  for (const arr of groups.values()) out.push(foldProjectEntries(arr));
  return out;
}

function writeAtomic(file: string, entry: ProjectRegistryEntry): void {
  atomicWriteSync(file, JSON.stringify(entry, null, 2) + '\n');
}

/** Create-if-absent. Leaves an existing record (a synced rename or stop) untouched. */
export function ensureProjectEntry(personalRoot: string, input: { name: string; repoName: string }): void {
  if (!isSafeName(input.name)) throw new Error(`project-registry: invalid name '${input.name}'`);
  const dir = registryDir(personalRoot);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${input.name}.json`);
  if (fs.existsSync(file)) return;
  writeAtomic(file, {
    schemaVersion: PROJECT_REGISTRY_SCHEMA,
    name: input.name, repoName: input.repoName,
    displayName: input.name, state: 'active', updatedAt: Date.now(),
    description: null, descriptionUpdatedAt: 0,
  });
}

// Locked read-modify-write on the canonical file: guards dev instance + built app on this
// device (writers need not fold copies). Callback returns null to skip the write.
async function mutateCanonical(
  personalRoot: string, name: string,
  fn: (cur: ProjectRegistryEntry | null) => ProjectRegistryEntry | null,
): Promise<void> {
  if (!isSafeName(name)) throw new Error(`project-registry: invalid name '${name}'`);
  const dir = registryDir(personalRoot);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${name}.json`);
  const committed = await mutateFileUnderLock(file, (onDisk) => {
    const cur = onDisk ? parseEntry(onDisk) : null;
    const next = fn(cur);
    return next === null ? null : JSON.stringify(next, null, 2) + '\n'; // null → skip write
  });
  if (!committed) throw new Error(`project-registry: could not write ${name} (lock timeout)`);
}

/** Rename, preserving state and description. Spread `cur`, or a field a newer build wrote is
 *  dropped. */
export function setProjectDisplayName(
  personalRoot: string, name: string, repoName: string, displayName: string,
): Promise<void> {
  return mutateCanonical(personalRoot, name, (cur) => {
    if (cur && cur.displayName === displayName) return null; // no change — skip
    return {
      ...(cur ?? { description: null, descriptionUpdatedAt: 0 }),
      schemaVersion: PROJECT_REGISTRY_SCHEMA, name, repoName,
      state: cur?.state ?? 'active',
      displayName, updatedAt: Date.now(),
    };
  });
}

/** Stop: set state=stopped + bump updatedAt, PRESERVE displayName + description. */
export function setProjectStopped(
  personalRoot: string, name: string, repoName: string,
): Promise<void> {
  return mutateCanonical(personalRoot, name, (cur) => {
    if (cur && cur.state === 'stopped') return null; // already a tombstone — skip
    return {
      ...(cur ?? { description: null, descriptionUpdatedAt: 0 }),
      schemaVersion: PROJECT_REGISTRY_SCHEMA, name, repoName,
      displayName: cur?.displayName ?? name,
      state: 'stopped', updatedAt: Date.now(),
    };
  });
}

/** Bumps ONLY descriptionUpdatedAt. Empty becomes null. */
export function setProjectDescription(
  personalRoot: string, name: string, repoName: string, description: string,
): Promise<void> {
  const next = description.trim().slice(0, PROJECT_DESCRIPTION_MAX) || null;
  return mutateCanonical(personalRoot, name, (cur) => {
    if (cur && (cur.description ?? null) === next) return null; // no change — skip
    return {
      ...(cur ?? {}),
      schemaVersion: PROJECT_REGISTRY_SCHEMA, name, repoName,
      displayName: cur?.displayName ?? name,
      state: cur?.state ?? 'active',
      updatedAt: cur?.updatedAt ?? 0,   // NOT touched — that clock is displayName's
      description: next,
      descriptionUpdatedAt: Date.now(),
    };
  });
}

// ── Removed projects ───────────────────────────────────────────────────────────
// "Remove" = the `stopped` tombstone plus a marker in ProjectSync/Removed/, one file per
// project, only ever added. A separate marker, not a new `state`: older builds skip the folder,
// but would read an unknown state as `active` and RESTART syncing. Folders and the GitHub
// repo are kept.
function removedDir(personalRoot: string): string {
  return path.join(registryDir(personalRoot), 'Removed');
}

/** Mark a project removed from every device's lists. Idempotent. */
export async function markProjectRemoved(personalRoot: string, name: string): Promise<void> {
  if (!isSafeName(name)) throw new Error(`project-registry: invalid name '${name}'`);
  const dir = removedDir(personalRoot);
  await fs.promises.mkdir(dir, { recursive: true });
  const file = path.join(dir, `${name}.json`);
  if (await fs.promises.access(file).then(() => true, () => false)) return;
  await atomicWrite(file, JSON.stringify({ schemaVersion: PROJECT_REGISTRY_SCHEMA, name, removedAt: Date.now() }, null, 2) + '\n');
}

/** Every project name marked removed. Fail-soft: a bad file is just "not removed". */
export async function readRemovedProjects(personalRoot: string): Promise<Set<string>> {
  const out = new Set<string>();
  let names: string[];
  try { names = await fs.promises.readdir(removedDir(personalRoot)); } catch { return out; }
  await Promise.all(names.filter((n) => n.endsWith('.json')).map(async (n) => {
    try {
      const raw = JSON.parse(await fs.promises.readFile(path.join(removedDir(personalRoot), n), 'utf8'));
      if (raw && typeof raw.name === 'string' && isSafeName(raw.name)) out.add(raw.name);
    } catch { /* corrupt or vanished — skip */ }
  }));
  return out;
}
