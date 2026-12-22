/**
 * Sync state and backup config for the Sync UI: named backend instances, warnings, force sync.
 * The older flat config keys are still written on every change: SyncService reads some as a fallback.
 */

import fs from 'fs';
import path from 'path';
import os from 'os';
import type { SyncService } from './sync-service';
// Per-device recency and self-sync evidence live in sync-spaces/service.ts (no cycle: it does not import this file).
import { getLastSyncByDevice, getSelfLastSyncEpochMs, isSyncSpacesSyncing, spacesBackupCopyingTargets } from './sync-spaces/service';
// Same derivation as buildStatusData() in ipc-handlers.ts, so the two read paths cannot drift.
import { deriveSelfLastSyncEpochSec } from './sync-spaces/self-sync-status';
import { atomicWrite } from './atomic-write';
import { configNotice } from '../shared/backup-config-notices';
import { readBackupConfig, updateBackupConfig, startFreshBackupConfig, readRecoveryNote, clearRecoveryNote, ConfigDamagedError } from './backup-config';
import { log } from './logger';
import { syncSpacesBackupNow } from './sync-spaces/service';
import { targetForBackend } from './sync-spaces/backup-targets';
import type { BackupTarget } from './sync-spaces/daily-backup';
import { classifyPushError } from './sync-error-classifier';
import { isRunningOnPhone } from './backup-platform';

// SyncService delegation; set by main.ts on startup.
let syncServiceInstance: SyncService | null = null;
// The health-check gate is registered before the service exists, so it is kept here and applied to each one.
let syncHealthGate: (() => boolean) | null = null;

export function setSyncService(service: SyncService | null): void {
  // Stop the old service if replacing
  if (syncServiceInstance && service !== syncServiceInstance) {
    syncServiceInstance.stop();
  }
  syncServiceInstance = service;
  if (service && syncHealthGate) service.setHealthCheckGate(syncHealthGate);
}

export function setSyncHealthGate(gate: () => boolean): void {
  syncHealthGate = gate;
  syncServiceInstance?.setHealthCheckGate(gate);
}

// --- V2 Types: Multi-instance backend model ---

/** The three cloud service types the sync system supports. */
export type BackendType = 'drive' | 'github' | 'icloud';

/** A user-facing sync warning. Written to .sync-warnings.json. */
export interface SyncWarning {
  code: string;
  level: 'danger' | 'warn';
  backendId?: string;
  title: string;
  body: string;
  fixAction?: SyncFixAction;
  dismissible: boolean;
  stderr?: string;
  createdEpoch: number;
  /** Which half of a backup raised it: 'spaces' = conversations and project files, absent = settings and skills. Each half clears only its own. */
  source?: 'spaces';
}

export type SyncFixAction =
  | { label: string; kind: 'open-sync-setup'; payload?: { backendId?: string } }
  | { label: string; kind: 'open-external'; payload: { url: string } }
  | { label: string; kind: 'retry'; payload: { backendId: string } }
  | { label: string; kind: 'dismiss' }
  // Moves an unreadable backup-settings file aside.
  | { label: string; kind: 'start-fresh' }
  // Reads the settings file again (which retries a repair that could not be saved).
  | { label: string; kind: 'recheck-settings' };

/**
 * A single connected cloud backend instance.
 * Users can have multiple instances of the same type (e.g., two Drive accounts).
 * "syncEnabled" joins the hourly automatic backup; false = "storage only", uploaded by hand.
 */
export interface BackendInstance {
  id: string;                          // Stable slug, e.g. "drive-personal"
  type: BackendType;
  label: string;                       // User-visible name, e.g. "Personal Drive"
  syncEnabled: boolean;                // true = auto-sync; false = storage only
  config: Record<string, string>;      // Type-specific connection details
}

/**
 * Runtime status of a single backend instance (returned by getSyncStatus).
 * Extends BackendInstance with health information read from per-backend markers.
 */
export interface BackendInstanceStatus extends BackendInstance {
  connected: boolean;                  // Whether the backend was reachable on last attempt
  lastPushEpoch: number | null;        // Per-backend last push timestamp
  lastError: string | null;            // Last error message, null if healthy
  syncing: boolean;                    // A backup copy to this destination is running right now (real state, not the panel's)
}

/** Full sync status returned to the UI. */
export interface SyncStatus {
  backends: BackendInstanceStatus[];
  lastSyncEpoch: number | null;        // Global last-sync (any backend)
  backupMeta: {
    last_backup: string;
    platform: string;
    toolkit_version: string;
  } | null;
  warnings: SyncWarning[];
  syncInProgress: boolean;
  syncingBackendId: string | null;     // Which backend is currently syncing (the first, when several)
  copyingBackendIds: string[];         // Every backup a copy is running for right now
  syncedCategories: string[];
  // Per-device sync recency (machineId → epoch-ms of that device's most recent
  // successful sync), carried over the SyncHub. Keyed by the same machineId the
  // "Your devices" rows use, so the UI reads `lastSyncByDevice[d.id]`. Empty when
  // the hub is down / never connected — rows then fall back to their launch value.
  lastSyncByDevice: Record<string, number>;
}

/** Config shape for the multi-instance model. */
export interface SyncConfig {
  backends: BackendInstance[];
  // The older flat keys, still returned to callers of sync:get-config
  PERSONAL_SYNC_BACKEND: string;
  DRIVE_ROOT: string;
  PERSONAL_SYNC_REPO: string;
  ICLOUD_PATH: string;
  SYNC_WIFI_ONLY?: string;             // Android only — "true"/"false"
}

// --- Paths ---

// `let` so setClaudeDirForTests() can re-point them.
let claudeDir: string;
let configPath: string;
let syncMarkerPath: string;
let backupMetaPath: string;
let syncWarningsJsonPath: string;
let syncLockDir: string;
let backupLogPath: string;

function resolvePaths(home: string): void {
  claudeDir = path.join(home, '.claude');
  configPath = path.join(claudeDir, 'toolkit-state', 'config.json');
  syncMarkerPath = path.join(claudeDir, 'toolkit-state', '.sync-marker');
  backupMetaPath = path.join(claudeDir, 'backup-meta.json');
  syncWarningsJsonPath = path.join(claudeDir, '.sync-warnings.json');
  syncLockDir = path.join(claudeDir, 'toolkit-state', '.sync-lock');
  backupLogPath = path.join(claudeDir, 'backup.log');
}
resolvePaths(os.homedir());

/**
 * TEST-ONLY: re-point paths at a throwaway home, so tests never touch the real ~/.claude/.sync-warnings.json.
 * Setting HOME does not work: the import is hoisted, and Windows reads USERPROFILE.
 */
export function setClaudeDirForTests(home: string): void {
  resolvePaths(home);
  // Or a dismissal leaks into the next suite.
  dismissedThisRun.clear();
}

/** Per-backend sync marker path, used for tracking individual push times. */
function perBackendMarkerPath(backendId: string): string {
  return path.join(claudeDir, 'toolkit-state', `.sync-marker-${backendId}`);
}

// --- Helpers ---

async function readText(filePath: string): Promise<string> {
  try {
    return (await fs.promises.readFile(filePath, 'utf8')).trim();
  } catch {
    return '';
  }
}

async function readJson(filePath: string): Promise<any> {
  const text = await readText(filePath);
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function dirExists(dirPath: string): Promise<boolean> {
  try {
    const stat = await fs.promises.stat(dirPath);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.promises.access(filePath);
    return true;
  } catch {
    return false;
  }
}

// --- Config migration: flat keys -> storage_backends ---

/**
 * Generate a URL-safe slug from a backend type and user-assigned label.
 * Used as the stable ID for a backend instance.
 */
function generateBackendId(type: string, label: string): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')   // Replace non-alphanumeric with dashes
    .replace(/^-+|-+$/g, '');       // Trim leading/trailing dashes
  return `${type}-${slug || 'default'}`;
}

/** Build storage_backends from the flat keys: each previously active backend becomes a sync-enabled instance. */
function migrateConfigToV2(config: any): BackendInstance[] {
  const backends: BackendInstance[] = [];
  const backendStr: string = config?.PERSONAL_SYNC_BACKEND || 'none';
  const activeBackends = backendStr
    .split(',')
    .map((b: string) => b.trim().toLowerCase())
    .filter((b: string) => b && b !== 'none');

  // Drive — was active in old config = auto-sync on
  if (activeBackends.includes('drive')) {
    backends.push({
      id: 'drive-default',
      type: 'drive',
      label: 'Google Drive',
      syncEnabled: true,
      config: {
        DRIVE_ROOT: config?.DRIVE_ROOT || 'Claude',
        rcloneRemote: 'gdrive',  // Default rclone remote name
      },
    });
  }

  // GitHub
  if (activeBackends.includes('github')) {
    backends.push({
      id: 'github-default',
      type: 'github',
      label: 'GitHub',
      syncEnabled: true,
      config: {
        PERSONAL_SYNC_REPO: config?.PERSONAL_SYNC_REPO || '',
      },
    });
  }

  // iCloud
  if (activeBackends.includes('icloud')) {
    backends.push({
      id: 'icloud-default',
      type: 'icloud',
      label: 'iCloud',
      syncEnabled: true,
      config: {
        ICLOUD_PATH: config?.ICLOUD_PATH || '',
      },
    });
  }

  return backends;
}

/**
 * Regenerate the flat keys from storage_backends, on every write (first instance of each type). Still read by
 * getSyncConfig(), sync-service's configGet() fallback and migrateConfigToV2.
 */
function syncLegacyKeys(config: any): void {
  const backends: BackendInstance[] = config.storage_backends || [];

  // PERSONAL_SYNC_BACKEND = comma-separated list of sync-enabled types
  const syncEnabledTypes = [...new Set(
    backends.filter(b => b.syncEnabled).map(b => b.type)
  )];
  config.PERSONAL_SYNC_BACKEND = syncEnabledTypes.length > 0
    ? syncEnabledTypes.join(',')
    : 'none';

  // Use the first instance of each type for the flat config keys
  const firstDrive = backends.find(b => b.type === 'drive');
  const firstGithub = backends.find(b => b.type === 'github');
  const firstIcloud = backends.find(b => b.type === 'icloud');

  config.DRIVE_ROOT = firstDrive?.config.DRIVE_ROOT || 'Claude';
  config.PERSONAL_SYNC_REPO = firstGithub?.config.PERSONAL_SYNC_REPO || '';
  config.ICLOUD_PATH = firstIcloud?.config.ICLOUD_PATH || '';
}

/**
 * Read backend instances from config, auto-migrating if needed.
 * This is the single source of truth for what backends exist.
 */
export async function readBackendInstances(file: string = configPath): Promise<BackendInstance[]> {
  // backup-config.ts repairs or reports a damaged file; unrepairable reads as "no backups" and writes nothing.
  const r = await readBackupConfig(file);
  if (!r.ok) return [];
  if (Array.isArray(r.config.storage_backends)) return r.config.storage_backends;
  // Migrate on first read. A list that cannot be SAVED (full disk, read-only) is still returned, and retried next read.
  const migrated = migrateConfigToV2({ ...r.config });
  try {
    return await updateBackupConfig(file, (config) => {
      if (Array.isArray(config.storage_backends)) return config.storage_backends as BackendInstance[]; // another caller got there first
      config.storage_backends = migrated;
      syncLegacyKeys(config);
      return migrated;
    });
  } catch (e) {
    if (e instanceof ConfigDamagedError) return []; // the file became unusable between the two reads: the settings notice says so
    log('WARN', 'sync-state', 'Could not save the migrated backup list; using it for now', { error: String(e) });
    return migrated;
  }
}

// --- The settings file's own health ---

const CONFIG_RESTORED_CODE = 'CONFIG_RESTORED';
const CONFIG_SALVAGED_CODE = 'CONFIG_SALVAGED';
const CONFIG_DAMAGED_CODE = 'CONFIG_DAMAGED';
const CONFIG_WRITE_FAILED_CODE = 'CONFIG_WRITE_FAILED';
export const CONFIG_HEALTH_CODES = [CONFIG_RESTORED_CODE, CONFIG_SALVAGED_CODE, CONFIG_DAMAGED_CODE, CONFIG_WRITE_FAILED_CODE];

/** Notices about the saved backup settings. Reading the file here is what triggers a repair. */
export async function configHealthWarnings(file: string = configPath): Promise<SyncWarning[]> {
  const now = Math.floor(Date.now() / 1000);
  const read = await readBackupConfig(file);
  if (!read.ok) return [{ ...configNotice(read.kind === 'write-failed' ? 'write-failed' : 'damaged'), createdEpoch: now }];
  const note = await readRecoveryNote(file);
  if (!note) return [];
  return [{ ...configNotice(note.kind, note.backups), createdEpoch: Math.floor(Date.parse(note.at) / 1000) || now }];
}

/** "Start fresh": set a damaged, unrepairable settings file aside. Resolves true when it did. */
export async function startFreshBackupSettings(): Promise<boolean> {
  const moved = (await startFreshBackupConfig(configPath)) !== null;
  // The stored red notice must not outlive the problem until the next health check.
  if (moved) await clearWarningsByCode(CONFIG_DAMAGED_CODE);
  return moved;
}

// --- Warning store ---

/** Read .sync-warnings.json. Returns [] if missing or unparseable. */
export async function readWarnings(): Promise<SyncWarning[]> {
  const text = await readText(syncWarningsJsonPath);
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** Write warnings array atomically. Empty array → unlink the file. */
export async function writeWarnings(warnings: SyncWarning[]): Promise<void> {
  if (warnings.length === 0) {
    try { await fs.promises.unlink(syncWarningsJsonPath); } catch {}
    return;
  }
  await atomicWrite(syncWarningsJsonPath, JSON.stringify(warnings, null, 2));
}

/**
 * Add or replace a warning. De-dupes by (code, backendId) — only one warning
 * per (code, backendId) pair exists at a time, so repeated push failures
 * don't stack up.
 */
export async function addOrReplaceWarning(w: SyncWarning): Promise<void> {
  const all = await readWarnings();
  const filtered = all.filter(
    (x) => !(x.code === w.code && x.backendId === w.backendId && x.source === w.source),
  );
  filtered.push(w);
  await writeWarnings(filtered);
}

/** Remove a backend's warnings. `half` limits it to 'personal' (settings and skills) or 'spaces' (conversations); omitted clears both. */
export async function clearWarningsByBackend(backendId: string, half?: 'personal' | 'spaces'): Promise<void> {
  const all = await readWarnings();
  const mine = (x: SyncWarning) => half === undefined || (half === 'spaces' ? x.source === 'spaces' : x.source !== 'spaces');
  const filtered = all.filter((x) => !(x.backendId === backendId && mine(x)));
  if (filtered.length !== all.length) await writeWarnings(filtered);
}

/** Remove a code from EVERY backend. For global codes only; for push failures use clearWarningsByBackend. */
export async function clearWarningsByCode(code: string): Promise<void> {
  const all = await readWarnings();
  const filtered = all.filter((x) => x.code !== code);
  if (filtered.length !== all.length) await writeWarnings(filtered);
}

// --- Public API ---

/**
 * Read all sync state files and return a unified status object.
 * This is the primary data source for the Sync Management UI.
 */
export async function getSyncStatus(): Promise<SyncStatus> {
  const [backends, markerText, meta, storedWarnings, lockExists, copyingBackendIds] =
    await Promise.all([
      readBackendInstances(),
      readText(syncMarkerPath),
      readJson(backupMetaPath),
      readWarnings(),
      dirExists(syncLockDir),
      getCopyingBackendIds(),
    ]);

  // Ask the file itself: opening the panel may have just repaired it, and the stored copy lags.
  const configWarnings = await configHealthWarnings();
  const warnings = [...storedWarnings.filter((w) => !CONFIG_HEALTH_CODES.includes(w.code)), ...configWarnings];

  const backendStatuses: BackendInstanceStatus[] = await Promise.all(
    backends.map(async (b) => {
      const bMarkerText = await readText(perBackendMarkerPath(b.id));
      const lastPushEpoch = bMarkerText ? parseInt(bMarkerText, 10) || null : null;

      // lastError is the title of this backend's first danger warning.
      const pushFailure = warnings.find((w) => w.backendId === b.id && w.level === 'danger');
      const lastError = pushFailure ? pushFailure.title : null;
      const connected = !lastError;

      return { ...b, connected, lastPushEpoch, lastError, syncing: copyingBackendIds.includes(b.id) };
    }),
  );

  // Sync-spaces evidence first: the legacy marker is only stamped by Drive/iCloud pushes.
  const lastSyncEpoch = deriveSelfLastSyncEpochSec(getSelfLastSyncEpochMs(), markerText || null);

  const backupMeta = meta
    ? {
        last_backup: meta.last_backup || meta.timestamp || '',
        platform: meta.platform || '',
        toolkit_version: meta.toolkit_version || '',
      }
    : null;

  // Detect synced data categories by checking directory/file existence
  const categoryChecks = await Promise.all([
    dirExists(path.join(claudeDir, 'projects')).then((exists) =>
      exists ? 'memory' : null,
    ),
    dirExists(path.join(claudeDir, 'projects')).then((exists) =>
      exists ? 'conversations' : null,
    ),
    dirExists(path.join(claudeDir, 'encyclopedia')).then((exists) =>
      exists ? 'encyclopedia' : null,
    ),
    dirExists(path.join(claudeDir, 'skills')).then((exists) =>
      exists ? 'skills' : null,
    ),
    fileExists(path.join(claudeDir, 'settings.json')).then((exists) =>
      exists ? 'system-config' : null,
    ),
    dirExists(path.join(claudeDir, 'plans')).then((exists) =>
      exists ? 'plans' : null,
    ),
    dirExists(path.join(claudeDir, 'specs')).then((exists) =>
      exists ? 'specs' : null,
    ),
  ]);

  return {
    backends: backendStatuses,
    lastSyncEpoch,
    backupMeta,
    warnings,
    // Independent signals: either one means "in progress".
    syncInProgress: isSyncSpacesSyncing() || lockExists || copyingBackendIds.length > 0,
    syncingBackendId: copyingBackendIds[0] ?? null,
    copyingBackendIds,
    syncedCategories: categoryChecks.filter(Boolean) as string[],
    // See SyncStatus.
    lastSyncByDevice: getLastSyncByDevice(),
  };
}

/**
 * Read backend configuration from config.json.
 * Returns the new multi-instance format with legacy keys for compat.
 */
export async function getSyncConfig(): Promise<SyncConfig> {
  const read = await readBackupConfig(configPath);
  const config = read.ok ? read.config : {};
  const backends = config.storage_backends && Array.isArray(config.storage_backends)
    ? config.storage_backends
    : migrateConfigToV2(config);

  return {
    backends,
    PERSONAL_SYNC_BACKEND: config.PERSONAL_SYNC_BACKEND || 'none',
    DRIVE_ROOT: config.DRIVE_ROOT || 'Claude',
    PERSONAL_SYNC_REPO: config.PERSONAL_SYNC_REPO || '',
    ICLOUD_PATH: config.ICLOUD_PATH || '',
    SYNC_WIFI_ONLY: config.SYNC_WIFI_ONLY,
  };
}

/**
 * Merge sync config updates into config.json.
 * If updates.backends is provided, uses the new model and regenerates
 * legacy keys. Otherwise falls back to legacy flat-key updates.
 * Preserves all other keys (toolkit_root, etc.).
 */
export async function setSyncConfig(
  updates: Partial<SyncConfig>
): Promise<SyncConfig> {
  const existing = await updateBackupConfig(configPath, (existing) => {
    if (updates.backends) {
      // New model: replace the backends array and regenerate legacy keys
      existing.storage_backends = updates.backends;
      syncLegacyKeys(existing);
    } else {
      // Legacy flat-key update (old UI path) — merge and rebuild backends array
      if (updates.PERSONAL_SYNC_BACKEND !== undefined) existing.PERSONAL_SYNC_BACKEND = updates.PERSONAL_SYNC_BACKEND;
      if (updates.DRIVE_ROOT !== undefined) existing.DRIVE_ROOT = updates.DRIVE_ROOT;
      if (updates.PERSONAL_SYNC_REPO !== undefined) existing.PERSONAL_SYNC_REPO = updates.PERSONAL_SYNC_REPO;
      if (updates.ICLOUD_PATH !== undefined) existing.ICLOUD_PATH = updates.ICLOUD_PATH;
      // Re-derive storage_backends from flat keys so they stay in sync
      existing.storage_backends = migrateConfigToV2(existing);
    }
    if (updates.SYNC_WIFI_ONLY !== undefined) existing.SYNC_WIFI_ONLY = updates.SYNC_WIFI_ONLY;
    return { ...existing };
  }, { explicit: true });

  const backends: BackendInstance[] = existing.storage_backends || [];
  return {
    backends,
    PERSONAL_SYNC_BACKEND: existing.PERSONAL_SYNC_BACKEND || 'none',
    DRIVE_ROOT: existing.DRIVE_ROOT || 'Claude',
    PERSONAL_SYNC_REPO: existing.PERSONAL_SYNC_REPO || '',
    ICLOUD_PATH: existing.ICLOUD_PATH || '',
    SYNC_WIFI_ONLY: existing.SYNC_WIFI_ONLY,
  };
}

// --- Backend Instance CRUD ---

/**
 * Add a new backend instance. Auto-generates the id from type + label.
 * Returns the created instance. Writes to config.json immediately.
 */
export async function addBackend(
  instance: Omit<BackendInstance, 'id'>
): Promise<BackendInstance> {
  // Refused here too: phones and remote browsers reach this without the screens.
  if (instance.type === 'github') throw new Error('GitHub backups are no longer supported.');
  if (instance.type === 'drive' && isRunningOnPhone()) throw new Error("Google Drive backup isn't available on this phone.");
  const added = await updateBackupConfig(configPath, (config) => {
    const backends: BackendInstance[] = config.storage_backends || migrateConfigToV2(config);
    const id = generateBackendId(instance.type, instance.label);

    // Ensure ID uniqueness — append a counter if needed
    let finalId = id;
    let counter = 2;
    while (backends.some(b => b.id === finalId)) {
      finalId = `${id}-${counter}`;
      counter++;
    }

    const newInstance: BackendInstance = { ...instance, id: finalId };
    backends.push(newInstance);
    config.storage_backends = backends;
    syncLegacyKeys(config);
    return newInstance;
  }, { explicit: true });
  // The stale warning counts a never-successful backup from this moment.
  await atomicWrite(path.join(claudeDir, 'toolkit-state', `.sync-added-${added.id}`), String(Math.floor(Date.now() / 1000)))
    .catch((e) => log('WARN', 'sync-state', 'Could not record when the backup was added', { error: String(e) }));
  return added;
}

/**
 * Remove a backend instance by id. Cleans up per-backend state files.
 */
export async function removeBackend(id: string): Promise<void> {
  await updateBackupConfig(configPath, (config) => {
    const backends: BackendInstance[] = config.storage_backends || [];
    config.storage_backends = backends.filter(b => b.id !== id);
    syncLegacyKeys(config);
  }, { explicit: true });

  // Per-backend marker.
  const markerPath = path.join(claudeDir, 'toolkit-state', `.sync-marker-${id}`);
  try { await fs.promises.unlink(markerPath); } catch { /* may not exist */ }
  // benign: an older backup has no added-time file
  try { await fs.promises.unlink(path.join(claudeDir, 'toolkit-state', `.sync-added-${id}`)); } catch { /* may not exist */ }

  // Or a removed backend leaves a red dot forever.
  await clearWarningsByBackend(id);
}

/**
 * Update a backend instance's label, syncEnabled, or config fields.
 * Returns the updated instance.
 */
export async function updateBackend(
  id: string,
  updates: Partial<Omit<BackendInstance, 'id' | 'type'>>
): Promise<BackendInstance | null> {
  return updateBackupConfig(configPath, (config) => {
    const backends: BackendInstance[] = config.storage_backends || [];
    const index = backends.findIndex(b => b.id === id);
    if (index === -1) return null;
    // Merge updates into the existing instance
    const existing = backends[index];
    if (updates.label !== undefined) existing.label = updates.label;
    if (updates.syncEnabled !== undefined) existing.syncEnabled = updates.syncEnabled;
    if (updates.config !== undefined) existing.config = { ...existing.config, ...updates.config };
    config.storage_backends = backends;
    syncLegacyKeys(config);
    return existing;
  }, { explicit: true });
}

// --- "A backup copy is running" ---

/**
 * Backups being copied right now, by either half (SyncService, or the spaces backup job), so it survives reopening
 * the panel. `syncInProgress` cannot say which backup.
 */
export async function getCopyingBackendIds(): Promise<string[]> {
  const ids = new Set<string>(syncServiceInstance?.copyingBackendIds() ?? []);
  const targets = spacesBackupCopyingTargets();
  if (targets.length > 0) {
    for (const b of await readBackendInstances()) {
      const t = targetForBackend(b);
      if (t && targets.includes(`${t.type}|${t.base}`)) ids.add(b.id);
    }
  }
  return [...ids];
}

// --- Force Sync & Per-Backend Sync ---

/**
 * Run the conversations-and-project-files half of a backup and turn its failures into red warnings, so a
 * "finished" never hides them. True when every destination received everything.
 */
async function copySpacesTo(pairs: Array<{ backend: BackendInstance; target: BackupTarget }>): Promise<boolean> {
  if (pairs.length === 0) return true;
  const res = await syncSpacesBackupNow(pairs.map((p) => p.target));
  for (const f of res.failures) {
    const hit = pairs.find((p) => p.target.type === f.target.type && p.target.base === f.target.base);
    if (hit) await addOrReplaceWarning({ ...classifyPushError(f.message, hit.backend.type, hit.backend), source: 'spaces' });
  }
  // Only a success here clears this half's earlier warning.
  for (const p of pairs) {
    if (!res.failures.some((f) => f.target.type === p.target.type && f.target.base === p.target.base)) await clearWarningsByBackend(p.backend.id, 'spaces');
  }
  return res.ok;
}

function pairFor(backend: BackendInstance): { backend: BackendInstance; target: BackupTarget } | null {
  const target = targetForBackend(backend);
  return target ? { backend, target } : null;
}

/**
 * Trigger a force sync of all sync-enabled backends.
 * Delegates to the native SyncService, then copies conversations and project files to the same destinations.
 */
export async function forceSync(): Promise<{
  success: boolean;
  output: string;
  error: string;
}> {
  if (!syncServiceInstance) {
    return { success: false, output: '', error: 'SyncService not initialized' };
  }

  try {
    const result = await syncServiceInstance.push({ force: true });
    const backends = await readBackendInstances();
    const pairs = backends.filter((b) => b.syncEnabled).map(pairFor).filter((p): p is NonNullable<typeof p> => p !== null);
    const spacesOk = await copySpacesTo(pairs);
    // Every enabled backup unable to run on this device must not read as success.
    const enabled = backends.filter((b) => b.syncEnabled);
    if (enabled.length > 0 && pairs.length === 0 && result.backends.length === 0 && result.success) {
      return { success: false, output: '', error: 'Nothing was copied.' };
    }
    return {
      success: result.success && spacesOk,
      output: result.backends.join(', ') || 'No backends configured',
      // Shown to the user as the reason: plain words, no ids.
      error: result.errors > 0 || !spacesOk ? "Some backups didn't finish." : '',
    };
  } catch (e: any) {
    return { success: false, output: '', error: e.message || 'SyncService push failed' };
  }
}

/**
 * Push to a single specific backend (manual upsync).
 *
 * push() answers success for a backup it skips, so skips are turned into failures that say why here.
 */
export async function pushBackend(id: string): Promise<{
  success: boolean;
  error: string;
}> {
  if (!syncServiceInstance) {
    return { success: false, error: 'SyncService not initialized' };
  }

  try {
    const backend = (await readBackendInstances()).find((b) => b.id === id);
    if (!backend) return { success: false, error: 'That backup was not found.' };
    if (backend.type === 'github') return { success: false, error: 'GitHub backups are no longer supported, so nothing was copied.' };
    if (backend.type === 'drive' && isRunningOnPhone()) return { success: false, error: "Google Drive backup isn't available on this phone, so nothing was copied." };
    const result = await syncServiceInstance.push({ force: true, backendId: id });
    // A paused destination is included: this is the person asking for it by name.
    const pair = pairFor(backend);
    const spacesOk = await copySpacesTo(pair ? [pair] : []);
    // Skipped for any reason other than "another backup is running" (which answers success:false itself).
    if (result.success && !result.backends.includes(id)) return { success: false, error: 'Nothing was copied.' };
    return {
      success: result.success && spacesOk,
      // Shown to the user as the reason: plain words, no ids.
      error: result.errors > 0 || !spacesOk ? "Some files didn't upload." : '',
    };
  } catch (e: any) {
    return { success: false, error: e.message || `Push to ${id} failed` };
  }
}

/**
 * Read the last N lines of backup.log.
 * Parses JSON lines where possible for structured display.
 */
export async function getSyncLog(
  lines: number = 30
): Promise<string[]> {
  const content = await readText(backupLogPath);
  if (!content) return [];
  const allLines = content.split('\n').filter((l: string) => l.trim());
  return allLines.slice(-lines);
}

/** Codes dismissed during this app run, so the timed health check does not re-add them. */
const dismissedThisRun = new Set<string>();

/** True if the user dismissed this code during this app run. */
export function wasDismissedThisRun(code: string): boolean {
  return dismissedThisRun.has(code);
}

/**
 * Remove a warning by code. No-op if the warning has dismissible: false
 * (enforced server-side so UI bugs can't silence danger-level push failures).
 */
export async function dismissWarning(code: string): Promise<void> {
  // Dismiss even if not stored yet: the panel builds repair notices from the settings file itself.
  if (code === CONFIG_RESTORED_CODE || code === CONFIG_SALVAGED_CODE) {
    dismissedThisRun.add(code);
    await clearRecoveryNote(configPath);
    const stored = await readWarnings();
    if (stored.some((w) => w.code === code)) await writeWarnings(stored.filter((w) => w.code !== code));
    return;
  }
  const all = await readWarnings();
  const target = all.find((w) => w.code === code);
  if (!target || !target.dismissible) return;
  dismissedThisRun.add(code);
  const filtered = all.filter((w) => w !== target);
  await writeWarnings(filtered);
}
