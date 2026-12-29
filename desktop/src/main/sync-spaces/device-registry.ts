// desktop/src/main/sync-spaces/device-registry.ts
// Friendly, editable name per device: one `<deviceId>.json` under Personal/Devices (never
// under `.youcoded/`, which does not sync). A UUID cannot contain " (from ", so the
// conflict-copy helpers apply directly. Records are mutable: per-file, fail-soft parse,
// locked read-modify-write, and fold-on-read over the transport's conflict copies.
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { mutateFileUnderLock } from '../artifacts/cas-write';
import { laterOf, isConflictCopyName, extractConflictBase } from '../conversations/store-core';

export const DEVICE_REGISTRY_SCHEMA = 1;

/** This device's name in "Your devices", sync messages and conflict copies. On Android the
 *  backend's hostname is always "localhost", so the app passes YOUCODED_DEVICE_NAME. */
export function selfDeviceName(): string {
  // WHY the ending goes: a network adds ".local"/".lan"/".home" to a computer's name; it means nothing to a person
  return process.env.YOUCODED_DEVICE_NAME?.trim() || macComputerName() || os.hostname().replace(/\.(local|lan|home)$/i, '');
}

let macName: string | undefined;
/** The name in the Mac's own settings ("Sam's iMac"); its hostname is a mangled form of it. Empty elsewhere. */
function macComputerName(): string {
  if (process.platform !== 'darwin') return '';
  if (macName === undefined) {
    try { macName = execFileSync('/usr/sbin/scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
    catch { macName = ''; /* benign: the hostname serves */ }
  }
  return macName;
}

/** A row still carrying this default was never named by a person and may be replaced. */
const OLD_PHONE_DEFAULT_NAME = 'localhost';

export interface DeviceRecord {
  schemaVersion: number;
  id: string;        // stable device id (UUID) — the immutable filename identity
  name: string;      // synced, user-editable label; defaults to selfDeviceName()
  platform: string;  // process.platform of the device (win32 / darwin / linux / ...)
  lastSeen: number;  // ms epoch — last heartbeat; merges as MAX
  updatedAt: number; // ms epoch — last NAME edit; drives last-writer-wins for name
}

function registryDir(personalRoot: string): string {
  return path.join(personalRoot, 'Devices');
}

// FAIL-SOFT: a bad file damages one device row, never the list. A record without `id` or
// `name` is invalid.
function parseEntry(json: string): DeviceRecord | null {
  let raw: any;
  try { raw = JSON.parse(json); } catch { return null; }
  if (!raw || typeof raw !== 'object') return null;
  if (raw.schemaVersion !== DEVICE_REGISTRY_SCHEMA) return null;
  if (typeof raw.id !== 'string' || !raw.id) return null;
  if (typeof raw.name !== 'string' || !raw.name) return null;
  return {
    schemaVersion: DEVICE_REGISTRY_SCHEMA,
    id: raw.id,
    name: raw.name,
    platform: typeof raw.platform === 'string' ? raw.platform : '',
    lastSeen: typeof raw.lastSeen === 'number' && Number.isFinite(raw.lastSeen) ? raw.lastSeen : 0,
    updatedAt: typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
  };
}

// PURE, commutative + associative, so any copy order converges. name: last-writer-wins by
// updatedAt (laterOf breaks ties by content); platform follows it; lastSeen/updatedAt: MAX.
export function mergeDeviceEntries(a: DeviceRecord, b: DeviceRecord): DeviceRecord {
  const winner = laterOf(a, b, a.updatedAt, b.updatedAt); // name + platform LWW winner
  return {
    schemaVersion: DEVICE_REGISTRY_SCHEMA,
    id: winner.id,
    name: winner.name,
    platform: winner.platform,
    lastSeen: Math.max(a.lastSeen, b.lastSeen),
    updatedAt: Math.max(a.updatedAt, b.updatedAt),
  };
}

export function foldDeviceEntries(entries: DeviceRecord[]): DeviceRecord {
  return entries.reduce((acc, e) => mergeDeviceEntries(acc, e));
}

/** Read + fold every device record, skipping corrupt files. Fold-on-read is load-bearing: a
 *  rename left in a conflict copy must not lose to the stale canonical. Copies stay on disk. */
export function readDevices(personalRoot: string): DeviceRecord[] {
  const dir = registryDir(personalRoot);
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const groups = new Map<string, DeviceRecord[]>();
  for (const n of names) {
    if (!n.endsWith('.json')) continue;
    const full = path.join(dir, n);
    let e: DeviceRecord | null = null;
    try { if (fs.lstatSync(full).isFile()) e = parseEntry(fs.readFileSync(full, 'utf8')); }
    catch { /* corrupt / vanished — skip */ }
    if (!e) continue;
    // Group by the canonical `<id>.json`.
    const base = isConflictCopyName(n) ? extractConflictBase(n) : n;
    // The filename must match the record's own id, so a stray file folds nowhere.
    if (!base || base !== `${e.id}.json`) continue;
    const arr = groups.get(base) ?? [];
    arr.push(e);
    groups.set(base, arr);
  }
  const out: DeviceRecord[] = [];
  for (const arr of groups.values()) out.push(foldDeviceEntries(arr));
  return out;
}

// Locked read-modify-write on the canonical file: guards dev instance + built app on this
// device, where there is no git conflict copy to fold. Callback returns null to skip.
async function mutateCanonical(
  personalRoot: string, id: string,
  fn: (cur: DeviceRecord | null) => DeviceRecord | null,
): Promise<void> {
  if (!id || typeof id !== 'string') throw new Error(`device-registry: invalid id '${id}'`);
  const dir = registryDir(personalRoot);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.json`);
  const committed = await mutateFileUnderLock(file, (onDisk) => {
    const cur = onDisk ? parseEntry(onDisk) : null;
    const next = fn(cur);
    return next === null ? null : JSON.stringify(next, null, 2) + '\n'; // null → skip write
  });
  if (!committed) throw new Error(`device-registry: could not write ${id} (lock timeout)`);
}

/** Heartbeat + create-if-absent for THIS device. lastSeen always advances; `name` and
 *  `updatedAt` change only for a different `name`, so a bare heartbeat never clobbers a name
 *  synced from another device. */
export function upsertSelf(
  personalRoot: string, input: { id: string; name?: string; platform: string },
): Promise<void> {
  return mutateCanonical(personalRoot, input.id, (cur) => {
    const now = Date.now();
    if (!cur) {
      return {
        schemaVersion: DEVICE_REGISTRY_SCHEMA,
        id: input.id,
        name: input.name ?? selfDeviceName(), // default friendly name
        platform: input.platform,
        lastSeen: now,
        updatedAt: now,
      };
    }
    // A phone row still named "localhost" takes the phone's real name once.
    const healedName = input.name ?? (cur.name === OLD_PHONE_DEFAULT_NAME && selfDeviceName() !== OLD_PHONE_DEFAULT_NAME ? selfDeviceName() : undefined);
    const nameChanged = healedName !== undefined && healedName !== cur.name;
    const next: DeviceRecord = {
      schemaVersion: DEVICE_REGISTRY_SCHEMA,
      id: cur.id,
      name: nameChanged ? healedName! : cur.name,
      platform: input.platform, // keep fresh
      lastSeen: now,            // liveness always advances
      updatedAt: nameChanged ? now : cur.updatedAt,
    };
    // Skip only if truly nothing changed (same-ms heartbeat with identical fields).
    if (next.name === cur.name && next.platform === cur.platform
      && next.lastSeen === cur.lastSeen && next.updatedAt === cur.updatedAt) return null;
    return next;
  });
}

/** Rename: set `name` + bump `updatedAt` (the LWW stamp), PRESERVE lastSeen /
 *  platform. Seeds a record (platform from process.platform, lastSeen = now) if
 *  somehow absent. Skips the write when the name already matches (no churn). */
export function renameDevice(personalRoot: string, id: string, name: string): Promise<void> {
  return mutateCanonical(personalRoot, id, (cur) => {
    // parseEntry rejects an empty name, so writing one would make the row vanish.
    if (!name.trim()) return null;
    if (cur && cur.name === name) return null; // no change — skip
    const now = Date.now();
    return {
      schemaVersion: DEVICE_REGISTRY_SCHEMA,
      id,
      name,
      platform: cur?.platform ?? process.platform,
      lastSeen: cur?.lastSeen ?? now,
      updatedAt: now,
    };
  });
}

/** Remove a device row: the canonical file AND every conflict copy (readDevices does not
 *  require the canonical, so a surviving copy keeps it listed). A plain delete, not a
 *  tombstone: a device that is still alive re-registering is correct. Accepted races: a
 *  concurrent rename elsewhere, or an in-flight local write (no lock taken), can bring the row
 *  back; Remove again heals it. */
export async function removeDevice(personalRoot: string, id: string): Promise<void> {
  // An empty id is a caller bug.
  if (!id || typeof id !== 'string') throw new Error(`device-registry: invalid id '${id}'`);
  const dir = registryDir(personalRoot);
  let names: string[];
  try { names = await fs.promises.readdir(dir); } catch { return; } // no dir — nothing to remove
  const targets = names.filter((n) => n.endsWith('.json')
    && (isConflictCopyName(n) ? extractConflictBase(n) : n) === `${id}.json`);
  // One surviving copy keeps the device listed (Windows antivirus or a second app can lock
  // it): retry once, then fail so the UI does not claim success.
  let left: string[] = targets;
  for (let attempt = 0; attempt < 2 && left.length; attempt++) {
    const failed: string[] = [];
    for (const n of left) {
      try { await fs.promises.rm(path.join(dir, n), { force: true }); } catch { failed.push(n); }
    }
    left = failed;
  }
  if (left.length) throw new Error(`device-registry: could not remove ${left.length} file(s) for ${id}`);
}
