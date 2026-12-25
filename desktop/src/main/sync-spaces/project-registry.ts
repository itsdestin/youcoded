// desktop/src/main/sync-spaces/project-registry.ts
// Per-project registry for cross-device discovery, rename and stop: one JSON file per project
// under Personal/ProjectSync (never under `.youcoded/`, which does not sync).
//
// Merge: every Stop adds a token to `stops`, "sync it again" adds the tokens it saw to `onAgain`; both only grow, and `state` is 'stopped' while a stop
// is not lifted (so a stale device can't un-stop);
// displayName is last-writer-wins by updatedAt; description by its OWN clock.
// FOLD-ON-READ IS LOAD-BEARING: remote-wins can leave the loser canonical, resurrecting a
// stopped project. In memory only; copy files stay.
import { cleanedSetting } from '../mesh/control/settings';
import fs from 'fs';
import { randomBytes } from 'crypto';
import path from 'path';
import { mapLimit } from '../map-limit';
import { mutateFileUnderLock } from '../artifacts/cas-write';
import { laterOf, isConflictCopyName, extractConflictBase } from '../conversations/store-core';
import { validateSyncName } from './guards';
import { PROJECT_DESCRIPTION_MAX } from '../../shared/artifacts/types';
import { atomicWrite, atomicWriteSync } from '../atomic-write';
import { emitLocalRecordChange } from '../conversations/record-changes';

export const PROJECT_REGISTRY_SCHEMA = 1;

type ProjectState = 'active' | 'stopped';

export interface ProjectRegistryEntry {
  schemaVersion: number;
  name: string;        // folder name under ~/YouCoded/Projects/ — the immutable sync identity
  repoName: string;    // repoNameForSpace(name) — deterministic, identical on every device
  displayName: string; // synced, user-visible label; defaults to name
  state: ProjectState; // derived from the two lists below
  stops?: string[];
  onAgain?: string[];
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
  // WHY a newer version is read, not refused (mesh/PROTOCOL.md): it is not damage; unknown fields are ignored and kept
  if (!Number.isInteger(raw.schemaVersion) || raw.schemaVersion < PROJECT_REGISTRY_SCHEMA) return null;
  if (typeof raw.name !== 'string' || !isSafeName(raw.name)) return null;
  if (typeof raw.repoName !== 'string' || !raw.repoName) return null;
  const onAgain = tokenList(raw.onAgain);
  const written = tokenList(raw.stops);
  const stops = stopsOf(raw.state, written, onAgain);
  return {
    ...raw,
    ...(stops.length ? { stops } : {}),
    ...(onAgain.length ? { onAgain } : {}),
    name: raw.name,
    repoName: raw.repoName,
    displayName: typeof raw.displayName === 'string' && raw.displayName ? raw.displayName : raw.name,
    state: stateOf(stops, onAgain),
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

function tokenList(v: unknown): string[] { return Array.isArray(v) ? v.filter((t): t is string => typeof t === 'string' && /^[0-9a-f]{1,32}$/.test(t)) : []; }
const forgets = (had: ProjectRegistryEntry | null, next: ProjectRegistryEntry | null): boolean =>
  !!had && (['stops', 'onAgain'] as const).some((k) => (had[k] ?? []).some((t) => !(next?.[k] ?? []).includes(t)));
/** A record stopped by an older build has no token: it is token '0'. */
const stopsOf = (state: unknown, stops: string[], onAgain: string[]): string[] => (state === 'stopped' && !stops.some((t) => !onAgain.includes(t)) ? both(stops, ['0']) : stops);
const stateOf = (stops: string[], onAgain: string[]): ProjectState => (stops.some((t) => !onAgain.includes(t)) ? 'stopped' : 'active');
const both = (a: string[] | undefined, b: string[] | undefined): string[] => [...new Set([...(a ?? []), ...(b ?? [])])].sort();

// PURE, commutative + associative, so any copy order converges. TRAP: `laterOf` breaks an
// equal-clock tie on JSON.stringify of what it is given, so give each dimension a wrapper with
// ONLY its own value. A whole entry makes the result depend on readdir order. Pinned by
// sync-spaces-project-registry.test.ts → "converges on the same record for every fold order".
export function mergeProjectEntries(a: ProjectRegistryEntry, b: ProjectRegistryEntry): ProjectRegistryEntry {
  const onAgain = both(a.onAgain, b.onAgain); const stops = both(stopsOf(a.state, a.stops ?? [], a.onAgain ?? []), stopsOf(b.state, b.stops ?? [], b.onAgain ?? []));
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
    state: stateOf(stops, onAgain),
    ...(stops.length ? { stops } : {}),
    ...(onAgain.length ? { onAgain } : {}),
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

// A second copy of each record beside it (`<name>.json.good`, which no reader of `.json` files sees), so a damaged record can be put back.
const goodCopy = (file: string): string => `${file}.good`;
/** WHY a copy is never replaced by one that knows less: a stop, or its lifting, would be lost. */
async function keepGood(file: string, json: string): Promise<void> {
  const had = await fs.promises.readFile(goodCopy(file), 'utf8').catch(() => null /* benign: no copy yet */);
  if (had === json || (had !== null && forgets(parseEntry(had), parseEntry(json)))) return;
  await atomicWrite(goodCopy(file), json).catch(() => { /* benign: made at the next reading */ });
}

/**
 * Keep the second copies, and put back any record that cannot be read: from its copy, and as stopped when `stoppedElsewhere` (the person's other devices) says so.
 * A record that cannot be put back is set aside (`<name>.json.damaged`) and a fresh one written, so one bad file never holds anything back.
 * Returns the names of the projects whose fresh record could not be written.
 */
export async function repairProjectRecords(personalRoot: string, repoNameOf: (name: string) => string, stoppedElsewhere: (name: string) => Promise<boolean>): Promise<string[]> {
  const dir = registryDir(personalRoot);
  const names = await fs.promises.readdir(dir).catch(() => [] as string[] /* benign: no records, or projectRecordsReadable says so */);
  for (const n of names.filter((x) => x.endsWith('.json'))) {
    const file = path.join(dir, n);
    const json = await fs.promises.readFile(file, 'utf8').catch(() => null /* benign: counted as damaged below */);
    if (json !== null && parseEntry(json)) { if (!isConflictCopyName(n)) await keepGood(file, json); continue; }
    const name = (isConflictCopyName(n) ? extractConflictBase(n) ?? n : n).replace(/\.json$/, '');
    if (isSafeName(name) && !isConflictCopyName(n)) {
      const good = await fs.promises.readFile(goodCopy(file), 'utf8').catch(() => null /* benign: none */);
      let back = good !== null ? parseEntry(good) : null;
      if (await stoppedElsewhere(name)) back = { ...(back ?? { schemaVersion: PROJECT_REGISTRY_SCHEMA, name, repoName: '', displayName: name, description: null, descriptionUpdatedAt: 0, updatedAt: Date.now() }), state: 'stopped' };
      if (back) {
        back.repoName ||= repoNameOf(name);
        try { await atomicWrite(file, JSON.stringify(back, null, 2) + '\n'); continue; } catch { /* benign: still damaged, tried again at the next reading */ }
      }
    }
    // only what was read and does not parse: a file that could not be read may be fine a moment later
    if (json !== null) await fs.promises.rename(file, `${file}.damaged`).catch(() => { /* benign: still there, tried again at the next reading */ });
  }
  const after = await fs.promises.readdir(dir).catch(() => [] as string[] /* benign: no records */);
  const failed: string[] = [];
  for (const n of after.filter((x) => x.endsWith('.json.damaged'))) {
    const base = n.slice(0, -'.damaged'.length); const name = base.slice(0, -'.json'.length);
    if (after.includes(base) || isConflictCopyName(base) || !isSafeName(name)) continue;
    // WHY the clocks are zero: any name or description another device set is newer than this blank one
    const fresh: ProjectRegistryEntry = { schemaVersion: PROJECT_REGISTRY_SCHEMA, name, repoName: repoNameOf(name), displayName: name, state: 'active', updatedAt: 0, description: null, descriptionUpdatedAt: 0 };
    try { await atomicWrite(path.join(dir, base), JSON.stringify(fresh, null, 2) + '\n'); } catch { failed.push(name); /* benign: tried again at the next reading */ }
  }
  return failed;
}

/** Can every project record be read? A "stopped" record that cannot is a stop nobody would hear of. */
export async function projectRecordsReadable(personalRoot: string): Promise<boolean> {
  const dir = registryDir(personalRoot);
  try {
    for (const n of await fs.promises.readdir(dir)) if (n.endsWith('.json') && !parseEntry(await fs.promises.readFile(path.join(dir, n), 'utf8'))) return false;
    return true;
  } catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT'; }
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
    // WHY nothing is written over `must`: it names something a change here would not respect (mesh/PROTOCOL.md)
    if ((cur as { must?: unknown[] } | null)?.must?.length) return null;
    const next = fn(cur);
    if (next && cur) next.schemaVersion = cur.schemaVersion;
    return next === null ? null : JSON.stringify(next, null, 2) + '\n'; // null → skip write
  });
  if (!committed) throw new Error(`project-registry: could not write ${name} (lock timeout)`);
  const now = await fs.promises.readFile(file, 'utf8').catch(() => null /* benign: nothing was written */);
  if (now !== null && parseEntry(now)) await keepGood(file, now);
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
  }).then(() => emitLocalRecordChange({ kind: 'project', name, fields: { displayName } }));   // WHY announced (record-changes.ts): the Mesh keeps a project's name in step on every device
}

/** Stop: a new token, PRESERVE displayName + description. Returns the stops that now stand (the Mesh records them under the project's shared id too). */
export async function setProjectStopped(
  personalRoot: string, name: string, repoName: string,
): Promise<string[]> {
  let standing: string[] = []; let made = false;
  await mutateCanonical(personalRoot, name, (cur) => {
    const live = (cur?.stops ?? []).filter((t) => !cur?.onAgain?.includes(t));
    if (live.length) { standing = live; return null; } // already stopped — skip
    const token = randomBytes(8).toString('hex'); standing = [token]; made = true;
    return {
      ...(cur ?? { description: null, descriptionUpdatedAt: 0 }),
      schemaVersion: PROJECT_REGISTRY_SCHEMA, name, repoName,
      displayName: cur?.displayName ?? name,
      stops: both(cur?.stops, standing),
      state: 'stopped', updatedAt: Date.now(),
    };
  });
  if (made) emitLocalRecordChange({ kind: 'project', name, fields: { stops: standing.join(' ') } });
  return standing;
}

/** A person's "sync it again": lifts the stops this device knows of, and no others. */
export async function setProjectOnAgain(personalRoot: string, name: string): Promise<string[]> {
  let lifted: string[] = [];
  await mutateCanonical(personalRoot, name, (cur) => {
    if (!cur || cur.state !== 'stopped') return null;
    lifted = (cur.stops ?? []).filter((t) => !cur.onAgain?.includes(t));
    return { ...cur, onAgain: both(cur.onAgain, lifted), state: 'active', updatedAt: Date.now() };
  });
  if (lifted.length) emitLocalRecordChange({ kind: 'project', name, fields: { onAgain: lifted.join(' ') } });
  return lifted;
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
  }).then(() => emitLocalRecordChange({ kind: 'project', name, fields: { description: next ?? '' } }));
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
  await writeRemovedMarker(personalRoot, name);
  emitLocalRecordChange({ kind: 'project', name, fields: { removed: true } });
}

/** The marker file itself, without announcing it: what arrived from another device is written through this, so it never echoes back to the Mesh. */
async function writeRemovedMarker(personalRoot: string, name: string): Promise<void> {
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

/**
 * Write what the Mesh says a project is into its record here, WITHOUT announcing it. Only the given fields change, each only when it differs; displayName and description are stamped now on their own clocks (so a stale copy the old sync left
 * behind loses), stops and their lifting are only ever added, and `removed` adds the marker. A project this device has no record for yet gets one (cross-device discovery), named as the folder. Returns whether anything was written.
 */
export async function applyRemoteProject(personalRoot: string, name: string, repoName: string, fields: { displayName?: string; description?: string; stops?: string; onAgain?: string; stopped?: boolean; removed?: boolean }, now: number): Promise<boolean> {
  let changed = false;
  const stops = [...tokenList(fields.stops?.split(' ')), ...(fields.stopped === true ? ['0'] : [])]; const onAgain = tokenList(fields.onAgain?.split(' '));
  if (fields.displayName !== undefined || fields.description !== undefined || stops.length || onAgain.length) {
    await mutateCanonical(personalRoot, name, (cur) => {
      const next: ProjectRegistryEntry = { ...(cur ?? { schemaVersion: PROJECT_REGISTRY_SCHEMA, name, repoName, displayName: name, state: 'active' as ProjectState, updatedAt: now, description: null, descriptionUpdatedAt: 0 }) };
      if (!cur) changed = true;
      if (typeof fields.displayName === 'string' && fields.displayName && fields.displayName !== next.displayName && fields.displayName !== cleanedSetting('displayName', next.displayName)) { next.displayName = fields.displayName; next.updatedAt = now; changed = true; }
      if (typeof fields.description === 'string') { const d = fields.description.trim().slice(0, PROJECT_DESCRIPTION_MAX) || null; if (d !== next.description) { next.description = d; next.descriptionUpdatedAt = now; changed = true; } }
      const s = both(next.stops, stops); const o = both(next.onAgain, onAgain);
      if (s.length !== (next.stops?.length ?? 0) || o.length !== (next.onAgain?.length ?? 0)) { next.stops = s; next.onAgain = o; next.state = stateOf(s, o); next.updatedAt = Math.max(next.updatedAt, now); changed = true; }
      return changed ? next : null;
    });
  }
  if (fields.removed === true && !(await readRemovedProjects(personalRoot)).has(name)) { await writeRemovedMarker(personalRoot, name); changed = true; }
  return changed;
}

type ImportField = { field: 'displayName' | 'description' | 'stops' | 'onAgain' | 'removed'; value: string | boolean; at: number };
/** Every project record this device holds plus the removed ones, as the Mesh's fields with the time each was set (for the one-time import into the Mesh): nothing is written. */
export async function readProjectsForImport(personalRoot: string): Promise<Array<{ name: string; fields: ImportField[] }>> {
  const out = new Map<string, ImportField[]>();
  for (const e of await readProjectRegistry(personalRoot)) {
    const f: ImportField[] = [];
    // WHY a name equal to the folder is not imported: that is the default every device already shows, and writing it would make a later real rename lose to nothing
    if (e.displayName !== e.name) f.push({ field: 'displayName', value: e.displayName, at: e.updatedAt });
    if (e.description) f.push({ field: 'description', value: e.description, at: e.descriptionUpdatedAt });
    for (const field of ['stops', 'onAgain'] as const) if (e[field]?.length) f.push({ field, value: e[field]!.join(' '), at: e.updatedAt });
    out.set(e.name, f);
  }
  for (const n of await readRemovedProjects(personalRoot)) (out.get(n) ?? out.set(n, []).get(n)!).push({ field: 'removed', value: true, at: 0 });
  return [...out].map(([name, fields]) => ({ name, fields }));
}
