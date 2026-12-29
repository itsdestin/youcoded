import type { LeftOut } from './git-transport';
// desktop/src/main/sync-spaces/service.ts
// Composition root: owns the singleton ManagedRoots/SpaceManager/Engine and exposes the
// functions IPC and remote-server call.
import fs from 'fs';
import { selfDeviceName } from './device-registry';
import os from 'os';
import path from 'path';
import { ManagedRoots } from './managed-roots';
import { SpaceManager, repoNameForSpace } from './space-manager';
import { GitTransport } from './git-transport';
import { SpaceSyncEngine } from './engine';
import { DailyBackup, BackupTarget, BackupRunResult } from './daily-backup';
import { importProjectFolder } from './import-project';
import { MAX_SYNC_FILE_BYTES, validateSyncName } from './guards';
import { createSyncHubSocket } from '../sync-hub-socket';
import { getGithubClient, GITHUB_AUTH_ERROR_CODE } from '../github-client';
import { makeRepoVisibilityChecker } from './repo-visibility';
import type { LeaseResult, SyncHubEvent } from '../sync-hub-socket';
import { mapLimit } from '../map-limit';
import { readProjectRegistry, projectRecordsReadable, repairProjectRecords, ensureProjectEntry, setProjectDisplayName, setProjectStopped, setProjectOnAgain, setProjectDescription, markProjectRemoved, readRemovedProjects } from './project-registry';
import { planReconcile, activeManagedSpaces } from './materialization-planner';
import type { SpaceSyncEvent, SyncSpace } from './types';
import { overlapsMeshRoot, isMeshRoot, meshRootPaths, meshStoppedPaths, hasMeshMarker } from '../mesh/files/mesh-roots';
import { setOldChatSyncOff } from '../conversations/old-sync-flag';
import { backupRunning, backupBranch, backupId, cloudSyncAllowed, recordBackupFailure, recordBackupOk, setBackupRunning } from './backup-lane';
import { copyHeldChats } from './held-chats';
import { activeMeshUi, meshSettled } from '../mesh/active';
import { reportFailure } from '../report-failure';
import { testCopyFolderRefusal } from '../test-copy';

let roots: ManagedRoots | null = null;
let manager: SpaceManager | null = null;
let engine: SpaceSyncEngine | null = null;
let backup: DailyBackup | null = null;
let backupTimer: ReturnType<typeof setInterval> | null = null;
let firstBackup: ReturnType<typeof setTimeout> | null = null;
const FIRST_BACKUP_AFTER_SWITCH_MS = 2 * 60_000;
let recentEvents: SpaceSyncEvent[] = [];
// Projects removed from every device's lists. In memory because readers are on click paths;
// refreshed at startup, on every discovery pass, and on a local remove.
let removedNames = new Set<string>();
/** Names removed by THIS run (see refreshRemoved's WHY). */
const locallyRemoved = new Set<string>();
// Over-limit files reported this launch, per space. Outside the 50-event buffer so the panel
// can keep listing them (the engine reports each once). status() drops shrunk or deleted ones.
const oversizeBySpace = new Map<string, Set<string>>();
let logFn: (m: string) => void = console.log;

// SyncHub: the WebSocket relaying "something changed" signals between this account's devices.
// The engine's poll is the fallback.
let hubSocket: ReturnType<typeof createSyncHubSocket> | null = null;
let hubStatus: 'off' | 'connecting' | 'connected' | 'disconnected' = 'off';

// Space between the reconnect catch-up syncs (see engine.syncStaggered): short, because the person may be waiting on them.
const CATCH_UP_GAP_MS = 1000;

// Durable per-MACHINE id; the hub keys sync recency on it. Null with no built app.
let machineId: string | null = null;

// machineId → epoch-ms of that device's last successful sync, from the hub. Cleared on
// teardown.
let lastSyncByDevice: Record<string, number> = {};
// Read by getSyncStatus() and the status:data push.
export function getLastSyncByDevice(): Record<string, number> { return lastSyncByDevice; }

/** Latest sync that REACHED GitHub across this device's spaces, or null. The MAX: one healthy
 *  space hides broken ones. */
export function getSelfLastSyncEpochMs(): number | null {
  if (!manager || !roots) return null;
  let max: number | null = null;
  for (const s of roots.spaces()) {
    const t = manager.lastSyncFor(s.id);
    if (t != null && (max === null || t > max)) max = t;
  }
  return max;
}

/** Destinations (`<type>|<base>`) the spaces backup is copying to right now. */
export function spacesBackupCopyingTargets(): string[] {
  return backup?.copyingTargets() ?? [];
}

/** Live: any space's sync currently in flight. */
export function isSyncSpacesSyncing(): boolean {
  return engine?.anySyncing() ?? false;
}

// Read per connect, so sign-in/out applies without a restart.
let authStore: { getToken(): string | null } | null = null;
export function setSyncSpacesAuthStore(store: { getToken(): string | null } | null): void {
  authStore = store;
}

// Lease bridge: the lease client lives in main.ts, the hub socket here. Narrow facades so
// this module never imports the lease client.

// Returns null when the hub is down (the client then falls back to its file, never blocks).
export function hubLeaseRequest(op: string, sessionId: string, deviceId: string, transferNonce?: string, expectedHolderId?: string): Promise<LeaseResult | null> {
  // Logged with elapsed time: lease failures are silent by design, so this is the only trace.
  if (!hubSocket) {
    console.warn(`[lease] ${op} ${sessionId.slice(0, 8)}: hub socket absent (status=${hubStatus}) — no delivery path, answering null`);
    return Promise.resolve(null);
  }
  const startedAt = Date.now();
  // The caller's transfer nonce must survive; a socket reqId only correlates replies.
  return (expectedHolderId !== undefined
    ? hubSocket.request(op, sessionId, deviceId, undefined, expectedHolderId)
    : transferNonce === undefined ? hubSocket.request(op, sessionId, deviceId)
    : hubSocket.request(op, sessionId, deviceId, transferNonce)).then(
    (r) => { console.log(`[lease] ${op} ${sessionId.slice(0, 8)}: ${r ? `ok=${r.ok} holder=${r.holder?.deviceId?.slice(0, 8) ?? 'none'}` : 'null (hub gave no answer)'} (${Date.now() - startedAt}ms)`); return r; },
    (e) => { console.warn(`[lease] ${op} ${sessionId.slice(0, 8)}: hub request failed after ${Date.now() - startedAt}ms: ${e?.message ?? e}`); throw e; },
  );
}

type LeaseEvent = Extract<SyncHubEvent, { type: 'lease-event' }>;
let leaseEventListener: ((ev: LeaseEvent) => void) | null = null;
// Wired by main.ts so a hub takeover-request reaches the holder.
export function setSyncSpacesLeaseEventListener(fn: ((ev: LeaseEvent) => void) | null): void { leaseEventListener = fn; }

// The ONE factory for every GitTransport here, so the token provider is never forgotten. A
// client error means "no token" (system credential helper still works).
function makeTransport(backup = false): GitTransport {
  return new GitTransport({
    // WHY its own repository for the backup (switch-over, old and new never share files): the Mesh keeps each project's history in `.youcoded/sync.git` and moves its `main` there; the old engine commits,
    // resets and moves `main` in the same place, so a push-only backup running there would have changed the Mesh's own history. The backup keeps to `backup.git`; it only READS the project's files.
    ...(backup ? { gitDirName: 'backup.git' } : {}),
    // WHY only the two-way sync: it runs again only when the Mesh no longer does (the Mesh switched off); the backup never writes the Mesh's history
    takeBackFromMesh: !backup,
    deviceName: selfDeviceName(), // the phone's real name, not "localhost"
    getAuthToken: async () => {
      try { return (await getGithubClient()?.getToken())?.token ?? null; }
      catch { return null; }
    },
    // WHY (card #377): the client remembers what `gh` said for ten minutes; git refusing the token is the signal that it may have changed
    onAuthRejected: () => { try { getGithubClient()?.invalidate?.(); } catch { /* benign: nothing was remembered to drop */ } },
    // Late-bound: startSyncSpaces reassigns logFn.
    log: (m) => logFn(m),
  });
}

// Enable/disable toggles are chained: interleaved, a disable would stop a half-started engine
// and the start would add watchers to a dead one.
let transition: Promise<void> = Promise.resolve();

// Project discovery: single-flight plus one coalesced rerun, so overlapping triggers can't
// race two createProject calls for one name.
let discovering = false;
let discoverAgain = false;

// Wired by main.ts so engine events reach remote clients (and, below, windows). Injected
// because remote-server imports this module, and Electron must not be required here.
let remoteBroadcast: ((e: SpaceSyncEvent) => void) | null = null;
let windowBroadcast: ((e: SpaceSyncEvent) => void) | null = null;
export function setSyncSpacesWindowBroadcaster(fn: ((e: SpaceSyncEvent) => void) | null): void {
  windowBroadcast = fn;
}
export function setSyncSpacesRemoteBroadcaster(fn: ((e: SpaceSyncEvent) => void) | null): void {
  remoteBroadcast = fn;
}

// Main-process subscribers, which have no webContents to receive on.
const localListeners = new Set<(e: SpaceSyncEvent) => void>();

export function onSyncSpacesEvent(fn: (e: SpaceSyncEvent) => void): () => void {
  localListeners.add(fn);
  return () => localListeners.delete(fn);
}

function broadcast(e: SpaceSyncEvent): void {
  // Stamped once, so every copy carries the same time ("Last synced N min ago").
  const stamped: SpaceSyncEvent = { ...e, at: Date.now() };
  recentEvents = [...recentEvents.slice(-49), stamped];
  if (stamped.type === 'oversize') {
    const set = oversizeBySpace.get(stamped.spaceId) ?? new Set<string>();
    for (const f of stamped.files) set.add(f);
    oversizeBySpace.set(stamped.spaceId, set);
  }
  // "Has really synced" evidence. An offline cycle still emits 'synced', so the marker moves
  // only on contact; it feeds "Last synced" and gates the green "All synced".
  try {
    if (stamped.type === 'synced' && stamped.at && stamped.contacted !== false) manager?.recordSyncSuccess(stamped.spaceId, stamped.at);
  } catch { /* a failed marker write must never block event delivery */ }
  // The GitHub backup's own record (push-only mode): the last upload that landed, and every refusal by code. A failure is also written to the log, once per change, so it is never quiet.
  try { if (backupMode) noteBackupEvent(stamped); } catch (cause) { /* WHY reported, not swallowed: a lost backup record would hide a failed upload; delivery below still goes on */ reportFailure({ what: 'record the GitHub backup result', cause, where: 'sync-spaces.broadcast' }); }
  try { windowBroadcast?.(stamped); } catch { /* window closing */ }
  // Remote clients.
  try { remoteBroadcast?.(stamped); } catch { /* remote server not up / closing */ }
  // Main-process subscribers, each isolated, BEFORE the hub send.
  for (const fn of localListeners) {
    try { fn(stamped); } catch { /* one bad listener must not strand the rest */ }
  }
  // Tell other devices to pull. LAST and isolated: a hub send must never block or break local
  // delivery. Only on 'synced' + pushed, so it cannot recurse.
  try {
    if (stamped.type === 'synced' && stamped.pushed && hubSocket) {
      const space = roots?.spaces().find(s => s.id === stamped.spaceId);
      if (space) hubSocket.sendSignal('space-updated', repoNameForSpace(space));
    }
  } catch { /* best-effort — the poll fallback covers it */ }

  // An applied Personal pull may have changed the registry: reconcile.
  try {
    if (stamped.type === 'synced' && stamped.updated && roots) {
      const personal = roots.spaces().find((s) => s.kind === 'personal');
      if (personal && stamped.spaceId === personal.id) void runDiscovery();
    }
  } catch { /* discovery is best-effort — boot/connect retries */ }
}

// ---- switch-over (mesh/switchover/old-effects.ts): the old sync can be told to stand down and to come back. false = today's behaviour exactly.
let oldPullOff = false;
/** The GitHub BACKUP: the old engine kept running in push-only mode (it uploads to `mesh-backup/<id>`, never pulls or merges, never writes `main`). Only meaningful while `oldPullOff`. */
let backupMode = false;
const lastBackupFailure = new Map<string, string>();
function noteBackupEvent(e: SpaceSyncEvent): void {
  // WHY contacted too (not only pushed): an idle device whose branch GitHub already holds reports contact with nothing to send; that is a confirmed backup, so the time moves on and old failure entries clear.
  if (e.type === 'synced' && (e.pushed || e.contacted === true)) { recordBackupOk(e.spaceId, e.at); lastBackupFailure.delete(e.spaceId); }
  else if (e.type === 'error') {
    const code = e.errorCode ?? 'error';
    recordBackupFailure({ spaceId: e.spaceId, code, message: e.message });
    // WHY once per change: the engine repeats a failing cycle every two minutes; the log should say it once, with the real reason
    if (lastBackupFailure.get(e.spaceId) !== `${code}|${e.message}`) { lastBackupFailure.set(e.spaceId, `${code}|${e.message}`); reportFailure({ what: 'upload the GitHub backup', cause: new Error(e.message), where: 'sync-spaces.backup', scope: e.spaceId }); }
  }
}
let started: Promise<void> = Promise.resolve();
/** True when GitHub sync has been turned on on this device (the saved setting; the engine need not be running). */
/** Test seam: is the old pull switched off right now. */
export const isOldSyncPullOff = (): boolean => oldPullOff;
export function githubSyncConfigured(): boolean { return (manager ?? new SpaceManager()).isEnabled(); }
/**
 * Is the older sync genuinely syncing two ways right now (GitHub sync on AND its pull not switched off)? Only then does it "own" project folders.
 * WHY (two-computer test, 2026-12-12): `spaces()` lists every folder under YouCoded/Projects whether or not any sync was ever set up, and the Mesh took that list as "kept in sync by the older sync",
 * so on a fresh install no project could be shared. After the switch the old engine is a push-only backup that reads files and never writes them, so it owns nothing either.
 */
export function oldTwoWaySyncActive(): boolean { return (!oldPullOff || oldEngineStopping) && githubSyncConfigured(); }
// WHY (review): the pull-off flag goes up at once (nothing may start the old engine again meanwhile), but the old engine may be in the MIDDLE of a cycle until its stop completes. Until then it still counts as syncing two ways,
// so the Mesh's claim check never says "unclaimed" while old files and history are still being written.
let oldEngineStopping = false;
/** Switch the old pull off (engine, hub and lease wiring stopped; chat mirror stopped) or back on (engine restarted when GitHub sync is on). The daily backup is left running. */
// WHY: `setOldSyncPullOff(false)` MUST stop a push-only backup engine before old two-way sync starts again (two engines on one repository, one pushing a
// backup branch and one syncing `main`, would fight). The `else` branch below does that when the engine it finds was the backup one.
export async function setOldSyncPullOff(off: boolean, backupPush = false): Promise<void> {
  const wasBackup = backupMode;
  oldPullOff = off;
  // WHY cloudSyncAllowed(): with cloud sync off the push-only backup engine never starts, so nothing is uploaded and mesh:state carries no backup (backupRunning() stays false)
  backupMode = off && backupPush && cloudSyncAllowed();
  setOldChatSyncOff(off);
  setBackupRunning(false); stopBackupSweep();
  if (off) {
    teardownHub();
    const e = engine; engine = null;
    if (!wasBackup && e) oldEngineStopping = true;
    try { await e?.stop(); } finally { oldEngineStopping = false; }
    await manager?.flush().catch(() => { /* benign: the next flush or quit writes it again */ });
    // WHY a fresh engine in push-only mode instead of leaving it stopped: after the switch GitHub is still the one-way backup (DECISIONS section 8); the engine is the same one, minus pull, hub, lease and discovery.
    if (backupMode) { await started; if (backupMode && manager?.isEnabled() && !engine && roots) await startEngine(logFn, true); }
  } else {
    await started;
    if (wasBackup) { const e = engine; engine = null; await e?.stop(); }   // the push-only engine must not outlive the switch back to two-way
    if (manager?.isEnabled() && !engine && roots) await startEngine(logFn);
  }
}
/** ONE real sync of every space, each reported on its own: only a cycle that reached GitHub counts as done. Waits for the start-up to finish first. */
export async function syncSpacesLastSync(): Promise<Array<{ spaceId: string; ok: boolean; reason: string | null }>> {
  await started;
  const eng = engine; const r = roots;
  if (!eng || !r) return [{ spaceId: 'all', ok: false, reason: 'the sync engine is not running' }];
  return Promise.all(r.spaces().map(async (s) => {
    let result: { ok: boolean; reason: string | null } = { ok: false, reason: 'no answer' };
    const off = onSyncSpacesEvent((e) => {
      if (e.spaceId !== s.id) return;
      if (e.type === 'synced') result = e.contacted === false ? { ok: false, reason: 'could not reach GitHub' } : { ok: true, reason: null };
      else if (e.type === 'error') result = { ok: false, reason: e.errorCode ?? 'error' };
      else if (e.type === 'conflict') result = { ok: false, reason: 'conflict' };
    });
    try { await eng.syncSpace(s); } finally { off(); }
    return { spaceId: s.id, ...result };
  }));
}

export type BackupNowResult = { ok: true } | { ok: false; failure: { reason: 'off' | 'sign-in' | 'private-check' | 'network' | 'failed' } };
/**
 * "Back up now": the push-only GitHub backup, once, for every project, right away. It is the SAME push as the scheduled one (the engine's own sync of each space, with its sign-in and private-repository checks),
 * so nothing is re-implemented. WHY it cannot run twice at once: the engine joins a run already in flight for a space (and waits for its follow-up), so a press during a scheduled run waits for that run.
 * The answer names the first real reason a space failed: sign-in, the private-repository check, the network, or anything else as `failed`.
 */
export async function backupNow(): Promise<BackupNowResult> {
  await started;
  const eng = engine;
  if (!eng || !backupMode) return { ok: false, failure: { reason: 'off' } };
  await bringHeldChats();
  await syncBackupSpacesNow().catch(() => { /* benign: a space that cannot be added shows up below as its own failure */ });
  const live = new Set(eng.liveSpaceIds());
  const spaces = (await activeSpaces()).filter((sp) => live.has(sp.id));
  const outcomes = await Promise.all(spaces.map(async (sp) => {
    let result: BackupNowResult = { ok: false, failure: { reason: 'failed' } };
    const off = onSyncSpacesEvent((e) => {
      if (e.spaceId !== sp.id) return;
      if (e.type === 'synced') result = e.contacted === false ? { ok: false, failure: { reason: 'network' } } : { ok: true };
      else if (e.type === 'error') {
        const m = String(e.message ?? '');
        result = { ok: false, failure: { reason: e.errorCode === GITHUB_AUTH_ERROR_CODE ? 'sign-in' : e.errorCode === 'repo-public' ? 'private-check' : /could not resolve|unable to access|timed out|connection|network/i.test(m) ? 'network' : 'failed' } };
      }
    });
    try { await eng.syncSpace(sp); } finally { off(); }
    return result;
  }));
  return outcomes.find((o) => !o.ok) ?? { ok: true };
}

/** Called once from main.ts after app ready. Roots always exist (the picker needs them); the
 *  engine starts only with sync enabled. */
export function startSyncSpaces(getBackupTargets: () => Promise<BackupTarget[]>, log: (m: string) => void, machineIdArg: string | null = null): Promise<void> {
  // WHY the wrapper: the last sync of the switch-over must wait for this start-up; the body below is unchanged and its first lines still run synchronously (main.ts reads getManagedRoots() right after).
  started = startSyncSpacesBody(getBackupTargets, log, machineIdArg);
  return started;
}
async function startSyncSpacesBody(getBackupTargets: () => Promise<BackupTarget[]>, log: (m: string) => void, machineIdArg: string | null): Promise<void> {
  logFn = log;
  // Set before startEngine, which also runs on a later enable toggle.
  machineId = machineIdArg;
  roots = new ManagedRoots();
  roots.ensure();
  void refreshRemoved();
  manager = new SpaceManager();
  if (manager.isEnabled() && (!oldPullOff || backupMode)) await startEngine(logFn, backupMode);
  backup = new DailyBackup();
  // runIfDue never throws, but resolving targets can; guard the timer.
  const runBackup = async () => {
    try {
      const targets = await getBackupTargets();
      if (targets.length || backupRunning()) await bringHeldChats();
      await backup!.runIfDue(await activeSpaces(), targets, logFn);
    }
    catch (e: any) { logFn(`sync-spaces: daily backup check failed: ${String(e?.message ?? e)}`); }
  };
  backupTimer = setInterval(() => { void runBackup(); }, 60 * 60 * 1000);
  (backupTimer as any).unref?.();
  // After the switch the first check waits: it would close today's backup before the Mesh, which holds other devices'
  // chats, has started.
  if (!oldPullOff) void runBackup();
  else { firstBackup = setTimeout(() => { void runBackup(); }, FIRST_BACKUP_AFTER_SWITCH_MS); (firstBackup as any).unref?.(); }
}

/**
 * "Back up now": copy every space to the given destinations. Never throws: a backup that
 * cannot start answers ok:false so the caller does not report "finished".
 */
export async function syncSpacesBackupNow(targets: BackupTarget[]): Promise<BackupRunResult> {
  if (!backup) return { ok: false, failures: targets.map((target) => ({ target, message: 'The backup service is still starting up.' })) };
  await bringHeldChats();
  try { return await backup.runNow(await activeSpaces(), targets, logFn); }
  catch (e: any) { return { ok: false, failures: targets.map((target) => ({ target, message: String(e?.message ?? e) })) }; }
}

// Both backups copy the Personal folder; chats that only ran on another device are written into it first.
let bringing: Promise<void> = Promise.resolve();
function bringHeldChats(): Promise<void> {
  bringing = bringing.then(async () => {
    const root = roots?.personalRoot;
    await meshSettled(60_000); // a Mesh still loading its chats
    const ui = activeMeshUi();
    // (through the screens' door, not the boot file: that one brings Electron into the super-host's runtime)
    if (root && ui) await copyHeldChats({ chats: ui.backupChats, chatLines: ui.copyLines }, path.join(root, 'Conversations'));
  }).catch((cause) => { reportFailure({ what: "add other devices' chats to the backup", cause, where: 'sync-spaces.backup' }); });
  return bringing;
}

// The single place stopped projects are excluded from what the engine runs.
async function activeSpaces() {
  if (!roots) return [];
  return activeManagedSpaces(await readProjectRegistry(roots.personalRoot), roots.spaces());
}

// Materialize a registered project this device lacks. ORDER IS LOAD-BEARING: ensureRemote
// first (an auth failure then creates nothing), addSpace before the first pull (a failed pull
// leaves a retriable empty space, not an orphan), then setRemote + syncSpace adopts origin.
async function materializeProject(entry: { name: string; repoName: string }): Promise<void> {
  if (!engine || !roots || !manager) return;
  // Identity is the lowercased name: a second folder differing only by case would sync into
  // the same repo and mix two trees.
  const lower = entry.name.toLowerCase();
  if (roots.listProjects().some((p) => p.name !== entry.name && p.name.toLowerCase() === lower)) return;
  const e = engine;
  const url = await manager.ensureRemote({ id: `project:${entry.name}`, kind: 'project', root: '' });
  const created = roots.createProject(entry.name);
  if (!created.ok) return; // taken locally between plan and now — idempotent no-op
  const space = roots.spaces().find((s) => s.id === `project:${entry.name}`);
  if (!space || engine !== e) return; // disabled mid-materialize — next boot/connect adds it
  await e.addSpace(space);
  const transport = makeTransport();
  await transport.setRemote(space, url);
  await e.syncSpace(space);
}

// Materialize missing projects and detach stopped ones (folder kept). Reads the registry ON
// DISK; syncing Personal here would recurse through broadcast(). Never throws; a failed
// project retries next boot/connect.
async function runDiscovery(): Promise<void> {
  if (!engine || !roots) return;
  if (discovering) { discoverAgain = true; return; }
  discovering = true;
  try {
    do {
      discoverAgain = false;
      if (!engine || !roots) break;
      await refreshRemoved(); // a remove made elsewhere arrives with this pull
      const registry = await readProjectRegistry(roots.personalRoot);
      // Sync may have been turned off during the read.
      if (!engine || !roots) break;
      const localNames = roots.listProjects().map((p) => p.name);
      const liveNames = engine.liveSpaceIds()
        .filter((id) => id.startsWith('project:')).map((id) => id.slice('project:'.length));
      const plan = planReconcile(registry, localNames, liveNames);
      for (const name of plan.toStop) {
        if (!engine) break;
        // 'projects-changed' makes the renderer refetch. Sentinel spaceId 'projects', so it
        // can't mask that project's error/synced dot.
        try { await engine.removeSpace(`project:${name}`); broadcast({ type: 'projects-changed', spaceId: 'projects' }); } // keep the folder
        catch (err: any) { broadcast({ type: 'error', spaceId: `project:${name}`, message: `Could not stop syncing "${name}": ${String(err?.message ?? err)}` }); }
      }
      for (const entry of plan.toMaterialize) {
        if (!engine || !roots) break;
        // Emitted only after success, with the sentinel id: a real project id would turn the
        // dot green over a failed first sync (syncSpace never throws).
        try { await materializeProject(entry); broadcast({ type: 'projects-changed', spaceId: 'projects' }); }
        catch (err: any) { broadcast({ type: 'error', spaceId: `project:${entry.name}`, message: `Could not add project "${entry.name}" from another device: ${String(err?.message ?? err)}` }); }
      }
    } while (discoverAgain);
  } finally {
    discovering = false;
  }
}

let backupSweepTimer: ReturnType<typeof setInterval> | null = null;
let backupSweepEngine: SpaceSyncEngine | null = null;
let backupSweepProvision: ((space: SyncSpace) => Promise<void>) | null = null;
function stopBackupSweep(): void { if (backupSweepTimer) clearInterval(backupSweepTimer); backupSweepTimer = null; backupSweepEngine = null; backupSweepProvision = null; }
/** Backup mode: add any active space (a project made since the last look) to the push-only engine and upload it. Also called by the timer. */
export async function syncBackupSpacesNow(): Promise<void> {
  const e = backupSweepEngine; const provision = backupSweepProvision;
  if (!e || !provision || engine !== e) return;
  const live = new Set(e.liveSpaceIds());
  for (const space of await activeSpaces()) {
    if (live.has(space.id) || engine !== e) continue;
    try { await e.addSpace(space); await provision(space); void e.syncSpace(space); }
    catch (err: any) { broadcast({ type: 'error', spaceId: space.id, message: String(err?.message ?? err), errorCode: typeof err?.syncErrorCode === 'string' ? err.syncErrorCode : undefined }); }
  }
}

async function startEngine(log: (m: string) => void, pushOnly = false): Promise<void> {
  const transport = makeTransport(pushOnly);
  // Every sync cycle of a remote-less space retries provisioning, so a failed enable heals
  // once the cause is fixed.
  const ensureProvisioned = async (space: SyncSpace) => {
    // WHY the same in backup mode: old sync gave every project its own private repository, so a project made after the switch needs one too or it would quietly be missing from the backup.
    const url = await manager!.ensureRemote(space);
    await transport.setRemote(space, url);
  };
  // Refuse to sync into a public repo. Cached per repo.
  // WHY a recheck time of 0 in backup mode: the repository must be confirmed private on EVERY push, not trusted for half an hour
  const checkVisibility = makeRepoVisibilityChecker((method, apiPath) => {
    const c = getGithubClient();
    if (!c) throw new Error('no github client');
    return c.api(method, apiPath);
  }, Date.now, pushOnly ? 0 : undefined);
  const verifyBeforeSync = async (space: SyncSpace) => {
    const url = manager!.remoteFor(space.id);
    if (url) await checkVisibility(url);
  };
  const branch = pushOnly ? backupBranch(await backupId()) : '';
  const e = new SpaceSyncEngine(transport, {
    onEvent: broadcast, ensureProvisioned, verifyBeforeSync,
    ...(pushOnly ? { pushOnly: { branch, verifyBeforePush: verifyBeforeSync } } : {}),
  });
  engine = e;
  // Re-checked after the await: a disable may have landed.
  const initialSpaces = await activeSpaces();
  if (engine !== e) { await e.stop(); return; }
  for (const space of initialSpaces) { // stopped projects are never re-added
    if (engine !== e) { await e.stop(); return; } // superseded: stop OUR instance or its watchers leak
    try {
      await e.addSpace(space);
      // Provision now so a failure shows at enable time.
      await ensureProvisioned(space);
      void e.syncSpace(space); // initial reconcile
    } catch (err: any) {
      log(`sync-spaces: failed to start space ${space.id}: ${String(err?.message ?? err)}`);
      // Keep the code: the panel offers Connect GitHub only for a coded sign-in failure.
      broadcast({ type: 'error', spaceId: space.id, message: String(err?.message ?? err), errorCode: typeof err?.syncErrorCode === 'string' ? err.syncErrorCode : undefined });
    }
  }

  // A superseded run (the boot start is not chained through `transition`) owns NO global
  // state: no socket, no hubStatus. Everything below is synchronous.
  if (engine !== e) return;
  // Backup mode stops here: no cross-device project discovery, no hub socket, no lease wiring (all of that is the two-way sync, which is over).
  if (pushOnly) {
    setBackupRunning(true);
    // WHY a sweep: discovery is off here, so a project created after the switch would never be added to the engine and would quietly miss the backup. Same spaces old sync backed up (Personal + every active project), added as they appear.
    backupSweepEngine = e; backupSweepProvision = ensureProvisioned;
    tellDeviceSync();   // WHY: the Mesh may have started before the project list could be read
    if (backupSweepTimer) clearInterval(backupSweepTimer);
    backupSweepTimer = setInterval(() => { void syncBackupSpacesNow(); }, 120_000); (backupSweepTimer as any).unref?.();
    return;
  }

  // Register this device's projects, then reconcile. Don't await Personal's sync: it can take
  // minutes on a backlog, and discovery re-runs when it lands (broadcast).
  backfillRegistry();
  void runDiscovery();

  // SyncHub only makes sync instant; being down never blocks it.
  hubStatus = 'connecting';
  const spaceForKey = (key: string) =>
    roots!.spaces().find((s) => repoNameForSpace(s) === key) ?? null;
  hubSocket = createSyncHubSocket({
    getToken: () => authStore?.getToken() ?? null,
    deviceName: selfDeviceName(), // the phone's real name, not "localhost"
    // Keys the hub's per-device recency map.
    deviceId: machineId ?? undefined,
    onEvent: (ev) => {
      if (ev.type === 'signal') {
        // Math.max: replayed and live signals can arrive out of order.
        if (ev.deviceId && ev.at) {
          lastSyncByDevice[ev.deviceId] = Math.max(lastSyncByDevice[ev.deviceId] ?? 0, ev.at);
        }
        if (ev.kind === 'space-updated') {
          // syncSpace coalesces, so bursts and replays are free.
          const space = spaceForKey(ev.spaceKey);
          if (space && engine) void engine.syncSpace(space);
        }
      } else if (ev.type === 'sync-map') {
        // The hub's snapshot is authoritative: replace.
        lastSyncByDevice = ev.map;
      } else if (ev.type === 'connected') {
        hubStatus = 'connected';
        console.log('[lease] hub connected');
        broadcast({ type: 'hub-status', spaceId: 'hub', status: 'connected' });
        // Pull anything missed while offline.
        if (engine && roots) void activeSpaces().then((list) => { engine?.syncStaggered(list, CATCH_UP_GAP_MS); }).catch(() => {});
        void runDiscovery(); // retry any project a prior materialize missed; apply stop tombstones
      } else if (ev.type === 'disconnected') {
        hubStatus = 'disconnected';
        console.log('[lease] hub disconnected');
        broadcast({ type: 'hub-status', spaceId: 'hub', status: 'disconnected' });
      } else if (ev.type === 'lease-event') {
        // The lease client filters by held session.
        console.log(`[lease] hub event received: ${JSON.stringify({ ...ev, type: undefined })}`);
        leaseEventListener?.(ev);
      }
    },
  });
  hubSocket.setDesired(true);
}

// setDesired(false) stops the reconnect loop BEFORE destroy(), so no retry fires.
function teardownHub(): void {
  hubSocket?.setDesired(false);
  hubSocket?.destroy();
  hubSocket = null;
  hubStatus = 'off';
  // A stale recency map must not outlive the hub.
  lastSyncByDevice = {};
}

export async function stopSyncSpaces(): Promise<void> {
  if (backupTimer) clearInterval(backupTimer);
  if (firstBackup) clearTimeout(firstBackup);
  stopBackupSweep();
  teardownHub();
  try {
    await engine?.stop();
  } finally {
    engine = null;
    // Flush SpaceManager's async write, or quitting just after turning sync off drops it. In
    // `finally`, after stop(), to include syncs that finish during it.
    await manager?.flush().catch(() => {});
  }
}

// Synchronous "is sync on?". Gates the lease acquire at session start, so users without sync
// never write leases.
export function isSyncSpacesEnabled(): boolean {
  return !oldPullOff && (manager?.isEnabled() ?? false);
}

// ---- IPC-facing functions (also used by remote-server cases) ----
/** Enable sync on this folder under this name moves nothing: a stopped project already where a synced one lives. One rule for the window's words and for the act. */
async function staysPut(sourcePath: string, name: string): Promise<boolean> {
  if (!roots || path.resolve(sourcePath) !== path.resolve(path.join(roots.projectsRoot, name))) return false;
  // (also a folder put there by hand, once the devices keep projects in step: there is nowhere to move it)
  return oldPullOff || (await deviceSync?.stopped?.(sourcePath)) === true;
}

/** `asked`: the enable-sync window also asks whether its press would move the folder. */
export async function syncSpacesStatus(asked?: { sourcePath: string; name: string }) {
  const registry = roots ? await readProjectRegistry(roots.personalRoot) : [];
  const byName = new Map(registry.map((e) => [e.name, e]));
  return {
    home: os.homedir(),
    ...(asked?.sourcePath ? { staysPut: await staysPut(asked.sourcePath, asked.name) } : {}),
    enabled: manager?.isEnabled() ?? false,
    // the devices keep projects in step themselves: a project is synced only by being switched on for that
    devicesSync: oldPullOff,
    spaces: roots?.spaces().map((s) => {
      const name = s.id.startsWith('project:') ? s.id.slice('project:'.length) : '';
      const rec = byName.get(name);
      return {
        ...s,
        remote: manager?.remoteFor(s.id) ?? null,
        // Ms epoch or null. The panel gates green on it.
        lastSyncAt: manager?.lastSyncFor(s.id) ?? null,
        // Synced display name + lifecycle state.
        displayName: rec?.displayName ?? name,
        // Unlike displayName, unset is null, not the space's name.
        description: rec?.description ?? null,
        state: meshStoppedPaths().includes(path.resolve(s.root)) ? 'stopped' : rec?.state ?? (s.kind === 'project' ? 'active' : undefined),
      };
    }) ?? [],
    recentEvents,
    // Projects kept in step between the person's own devices. WHY beside `spaces`, not in it: those are GitHub's, and one with no `remote` reads there as a half-finished set-up.
    mesh: meshEntries(byName),
    // Shared with other devices and failing to save here, over and over.
    failing: deviceSync?.failing?.() ?? [],
    waiting: deviceSync?.waiting?.() ?? [],
    stillMissing: deviceSync?.stillMissing?.() ?? [],
    notSyncing: deviceSync?.notSyncing?.() ?? [],
    alone: deviceSync?.alone?.() ?? false,
    // Removed projects and where their GitHub backup is (Backup & Sync lists them).
    removed: [...removedNames].sort().map((name) => ({
      name,
      displayName: byName.get(name)?.displayName ?? name,
      githubUrl: githubPageFor(name),
    })),
    oversize: await currentOversize(),
    oversizeLimitMb: MAX_SYNC_FILE_BYTES / (1024 * 1024),
    syncHub: hubStatus, // SyncHub connection state: 'off' when sync disabled
  };
}

/** Reported over-limit files that are still over the limit on disk. */
async function currentOversize(): Promise<Array<{ spaceId: string; files: string[] }>> {
  const out: Array<{ spaceId: string; files: string[] }> = [];
  for (const [spaceId, set] of oversizeBySpace) {
    const root = roots?.spaces().find((s) => s.id === spaceId)?.root;
    if (!root) continue;
    // Async and bounded: this runs on every status poll.
    const rels = [...set];
    const over = await mapLimit(rels, 8, async (rel) => {
      try { return (await fs.promises.stat(path.join(root, rel))).size > MAX_SYNC_FILE_BYTES; } catch { return false; }
    });
    const files = rels.filter((_, i) => over[i]);
    if (files.length) out.push({ spaceId, files });
  }
  return out;
}

function repoNameFor(name: string): string {
  return repoNameForSpace({ id: `project:${name}`, kind: 'project', root: '' });
}

async function pushPersonal(): Promise<void> {
  if (!engine || !roots) return;
  const personal = roots.spaces().find((s) => s.kind === 'personal');
  // Not awaited: waiting would hang rename/stop until the upload finished.
  if (personal) void engine.syncSpace(personal); // push the registry change to peers
}

/** Rename changes only the SYNCED display name; the folder does not move. */
export async function syncSpacesRenameProject(name: string, displayName: string) {
  if (!roots) return { ok: false as const, error: 'Sync is still starting up — try again in a moment' };
  await setProjectDisplayName(roots.personalRoot, name, repoNameFor(name), displayName);
  await pushPersonal();
  return { ok: true as const };
}

/** Sets the SYNCED description only. */
export async function syncSpacesSetProjectDescription(name: string, description: string) {
  if (!roots) return { ok: false as const, error: 'Sync is still starting up — try again in a moment' };
  await setProjectDescription(roots.personalRoot, name, repoNameFor(name), description);
  await pushPersonal();
  return { ok: true as const };
}

/** Re-read the removed-project markers; tell the renderer if the set changed. */
async function refreshRemoved(): Promise<void> {
  if (!roots) return;
  // Union with this run's removes: a read begun before a remove finished would drop it.
  const next = new Set([...(await readRemovedProjects(roots.personalRoot)), ...locallyRemoved]);
  const changed = next.size !== removedNames.size || [...next].some((n) => !removedNames.has(n));
  removedNames = next;
  if (changed) broadcast({ type: 'projects-changed', spaceId: 'projects' });
}

/** True when this synced project was removed from every device's lists. */
export function isRemovedProject(name: string): boolean {
  return removedNames.has(name);
}

/** The project's GitHub page: this device's own remote, or null. Never guess an address (it
 *  404s for a project never backed up). Only a link; the app never deletes on GitHub. */
function githubPageFor(name: string): string | null {
  const own = manager?.remoteFor(`project:${name}`);
  if (own && /^https:\/\/github\.com\//.test(own)) return own.replace(/\.git$/, '');
  return null;
}

/** Remove = stop syncing on every device AND take it off every device's lists. Folders, files
 *  and the GitHub backup are all kept. */
export async function syncSpacesRemoveProject(name: string) {
  if (!roots) return { ok: false as const, error: 'Sync is still starting up — try again in a moment' };
  // Refuse a bad name before writing anything. Once the stop is written it is ALWAYS pushed
  // and detached, even if the marker fails: worst case equals "Stop syncing", and Remove
  // again finishes.
  if (validateSyncName(name) !== null) return { ok: false as const, error: "This project's name can't be used by sync, so it couldn't be removed. Nothing was changed." };
  await stopUnderId(name, await setProjectStopped(roots.personalRoot, name, repoNameFor(name)));
  let marked = true;
  try {
    await markProjectRemoved(roots.personalRoot, name);
    locallyRemoved.add(name);
    removedNames = new Set([...removedNames, name]);
  } catch {
    marked = false;
  }
  await pushPersonal();
  if (engine) await engine.removeSpace(`project:${name}`);
  tellDeviceSync();
  broadcast({ type: 'projects-changed', spaceId: 'projects' });
  if (!marked) return { ok: false as const, error: "Syncing stopped on all your devices, but the project couldn't be taken off your lists. Try again." };
  return { ok: true as const };
}

/** WHY under the shared id too: a stop by name alone is escaped by renaming the folder. */
async function stopUnderId(name: string, tokens: string[]): Promise<void> {
  const folder = roots?.listProjects().find((p) => p.name === name)?.path;
  if (folder) await deviceSync?.stop?.(folder, true, tokens)?.catch(deviceSyncFailed);
}

/** Stop syncing: tombstone the registry record, push it, detach the live space, KEEP the
 *  folder. Peers detach theirs through discovery. */
export async function syncSpacesStopProject(name: string) {
  // a folder outside YouCoded Projects is named `mesh:<folder>`: only device sync knows it
  if (name.startsWith(MESH_SPACE)) {
    const stopped = await deviceSync?.stop?.(name.slice(MESH_SPACE.length), true).catch((cause) => { deviceSyncFailed(cause); return false; });
    if (!stopped) return { ok: false as const, error: "Couldn't stop syncing this project. Try again." };
    notifyProjectsChanged();
    return { ok: true as const };
  }
  if (!roots) return { ok: false as const, error: 'Sync is still starting up — try again in a moment' };
  if (validateSyncName(name) !== null) return { ok: false as const, error: "This project's name can't be used by sync, so it couldn't be stopped. Nothing was changed." };
  try {
    await stopUnderId(name, await setProjectStopped(roots.personalRoot, name, repoNameFor(name)));
  } catch (err: any) {
    logFn(`sync-spaces: could not stop "${name}": ${String(err?.message ?? err)}`);
    return { ok: false as const, error: "Couldn't stop syncing this project. Try again." };
  }
  await pushPersonal();
  if (engine) await engine.removeSpace(`project:${name}`);
  tellDeviceSync();
  return { ok: true as const };
}

/** The error an enable gets while the old pull is off and no backup may run either. The empty message makes Settings print
 *  its own "Something went wrong." line. */
export class OldSyncPausedError extends Error { readonly code = 'old-sync-paused'; constructor() { super(''); this.name = 'OldSyncPausedError'; } }

export async function syncSpacesEnable(enabled: boolean) {
  // After the switch, "on" means the upload-only backup. Refused only where not even that can run: saved "on" with nothing
  // uploading would look backed up.
  if (enabled && oldPullOff && !backupMode) throw new OldSyncPausedError();
  if (!manager) throw new Error('Sync is still starting up — try again in a moment');
  manager.setEnabled(enabled);
  // Chained (see `transition`); the .catch keeps one failure from poisoning later toggles.
  const run = transition.catch(() => { /* previous transition already surfaced its error */ }).then(async () => {
    if (enabled && !engine && (!oldPullOff || backupMode)) await startEngine(logFn, backupMode);
    if (!enabled && engine) {
      // Null BEFORE stopping so an in-flight boot start sees it was superseded.
      const current = engine;
      engine = null;
      setBackupRunning(false); stopBackupSweep();
      teardownHub(); // stop cross-device signalling too — the engine is going away
      await current.stop();
      // Refetch status, or stale error dots stay after sync is off.
      broadcast({ type: 'projects-changed', spaceId: 'projects' });
    }
  });
  transition = run;
  await run;
  // WHY: setEnabled only queues the save; a failed write was held in memory and never reported, so the
  // switch looked saved and flipped back after a restart. Waiting here rejects with the write error, which
  // the Sync panel already shows as its error note on a failed toggle. The switch itself stays applied
  // for this session and the save is retried by the next change.
  await manager!.flush();
  return syncSpacesStatus();
}

type MeshEntry = { id: string; kind: 'project'; root: string; displayName?: string; description?: string | null; state?: 'active' | 'stopped'; mesh: true };
/** A folder outside YouCoded Projects has no project record: it says Synced and can be retried, but has no Stop or remove-everywhere (those go by project name). */
function meshEntries(byName: Map<string, { displayName?: string; description?: string | null; state?: 'active' | 'stopped' }>): MeshEntry[] {
  const listed = roots?.listProjects() ?? [];
  const inProjects: MeshEntry[] = listed.filter((p) => isMeshRoot(p.path)).map((p) => {
    const rec = byName.get(p.name);
    return { id: `project:${p.name}`, kind: 'project', root: p.path, displayName: rec?.displayName ?? p.name, description: rec?.description ?? null, state: rec?.state ?? 'active', mesh: true };
  });
  const names = new Set(listed.map((p) => path.resolve(p.path)));
  const outside: MeshEntry[] = meshRootPaths().filter((f) => !names.has(path.resolve(f))).map((f) => ({ id: `${MESH_SPACE}${f}`, kind: 'project', root: f, mesh: true }));
  const stopped: MeshEntry[] = meshStoppedPaths().filter((f) => !isMeshRoot(f) && !names.has(path.resolve(f))).map((f) => ({ id: `${MESH_SPACE}${f}`, kind: 'project', root: f, state: 'stopped', mesh: true }));
  return [...inProjects, ...outside, ...stopped];
}

export async function syncSpacesSyncNow(spaceId?: string): Promise<{ ok: boolean; reason?: string }> {
  // "Try again" on a project that keeps failing to save: `mesh:<folder>` when GitHub sync holds no such project
  const folder = spaceId?.startsWith(MESH_SPACE) ? spaceId.slice(MESH_SPACE.length)
    : roots?.spaces().find((s) => s.id === spaceId)?.root ?? roots?.listProjects().find((p) => `project:${p.name}` === spaceId && isMeshRoot(p.path))?.path;
  if (folder) await deviceSync?.retry?.(folder);
  if (spaceId?.startsWith(MESH_SPACE)) return { ok: true };
  if (oldPullOff && !backupMode) return { ok: false, reason: 'old-sync-paused' }; // WHY: nothing would sync, so "ok" would be a lie
  // spaceId narrows to one space. Resolves when the syncs FINISH, so "Syncing…" lasts that
  // long; outcomes arrive as events.
  const eng = engine;
  const r = roots;
  if (eng && r) {
    await Promise.allSettled(r.spaces()
      .filter((s) => !spaceId || s.id === spaceId)
      .map((s) => eng.syncSpace(s)));
  }
  return { ok: true };
}

// Bounded syncNow for the takeover handoff: wait for the final turn to reach the space, but
// never hard-block on a slow network (the push continues in the background).
export async function syncSpacesSyncNowAwaited(spaceId: string, timeoutMs: number): Promise<void> {
  if (!roots?.spaces().some((s) => s.id === spaceId)) return; // no arg would mean "sync everything"
  await Promise.race([
    syncSpacesSyncNow(spaceId),
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}

// ---- device sync (the Mesh) and projects -----------------------------------------------------------------------------------
// WHY set from outside: after the switch the Mesh keeps projects in step and this module only backs them up; it cannot import the running Mesh.
export interface DeviceSyncProjects { turnOn(folder: string): Promise<unknown>; reconcile(): Promise<void>; failing?(): Array<{ folder: string; why: string }>; waiting?(): Array<{ folder: string; device: string }>; stillMissing?(): Array<{ folder: string; devices: string[] }>; notSyncing?(): Array<{ folder: string; files: LeftOut[] }>; alone?(): boolean; retry?(folder: string): Promise<void>; stop?(folder: string, everywhere: boolean, tokens?: string[]): Promise<boolean>; stopped?(folder: string): Promise<boolean>; again?(folder: string): Promise<boolean>; removed?(folder: string): Promise<boolean>; stoppedByName?(name: string): Promise<boolean>; renamed?(folder: string, name: string): Promise<void> }
let deviceSync: DeviceSyncProjects | null = null;
const MESH_SPACE = 'mesh:';
const deviceSyncFailed = (cause: unknown): void => reportFailure({ what: 'keep a project in step with the other devices (the next start tries again)', cause, where: 'sync-spaces.device-sync' });
export function setDeviceSyncProjects(d: DeviceSyncProjects | null): void { deviceSync = d; tellDeviceSync(); }
function tellDeviceSync(): void { void deviceSync?.reconcile().catch(deviceSyncFailed); }
/** The project folders for device sync. `off` = the person pressed Stop syncing or Remove (a record says so; no record is never "off"). `on` only for a device that had GitHub sync turned on.
 *  `all` = every project folder. WHY not spaces(): it leaves out folders the Mesh holds, a set that changes while the records are read, and a project that started in between was taken for stopped. */
export async function syncedProjectFolders(): Promise<{ on: string[]; off: string[]; all: string[]; unsure: boolean; damaged?: string[] }> {
  if (!roots) return { on: [], off: [], all: [], unsure: true };
  const damagedNames = await repairProjectRecords(roots.personalRoot, repoNameFor, async (name) => (await deviceSync?.stoppedByName?.(name)) === true);
  const unsure = !(await projectRecordsReadable(roots.personalRoot));
  const registry = await readProjectRegistry(roots.personalRoot);
  const stopped = new Set(registry.filter((e) => e.state === 'stopped').map((e) => e.name));
  const projects = roots.listProjects();
  const all = projects.map((p) => p.path);
  return { on: githubSyncConfigured() ? projects.filter((p) => !stopped.has(p.name)).map((p) => p.path) : [], off: projects.filter((p) => stopped.has(p.name)).map((p) => p.path), all, unsure, damaged: projects.filter((p) => damagedNames.includes(p.name)).map((p) => p.path) };
}
/** A folder taken off the saved list must not go on syncing where nothing shows it. YouCoded's own projects are removed by syncSpacesRemoveProject, by name. Throws, so a folder that could not be stopped stays listed. */
export async function syncSpacesFolderRemoved(folder: string): Promise<void> {
  if (roots?.listProjects().some((p) => path.resolve(p.path) === path.resolve(folder))) return;
  if (await deviceSync?.stop?.(folder, false)) notifyProjectsChanged();
}
/** A folder on the project list was renamed: a synced one outside YouCoded Projects shows that name on every device. Not awaited by the rename itself. */
export async function syncSpacesFolderRenamed(folder: string, name: string): Promise<void> {
  await deviceSync?.renamed?.(folder, name)?.catch(deviceSyncFailed);
}
/** A project turned on after the switch: backed up to GitHub one way, and kept in step by the Mesh. WHY never the two-way setup below: it made a second syncing history beside the backup's own. */
async function turnOnAfterSwitch(folder: string): Promise<void> {
  await syncBackupSpacesNow();
  await deviceSync?.turnOn(folder).catch(deviceSyncFailed);
}

// repoName derives purely from the id, so every device writes the same file.
function registerProject(name: string, root: string): void {
  if (!roots) return;
  ensureProjectEntry(roots.personalRoot, {
    name,
    repoName: repoNameForSpace({ id: `project:${name}`, kind: 'project', root }),
  });
}

// Runs on every engine start, so projects made while sync was off get registered. Each is
// isolated: one refused folder name (`notes:2026`) must not abort startEngine.
function backfillRegistry(): void {
  if (!roots) return;
  for (const p of roots.listProjects()) {
    try { registerProject(p.name, p.path); }
    catch (err: any) { logFn(`sync-spaces: skipped registering "${p.name}" (unsafe name): ${String(err?.message ?? err)}`); }
  }
}

/** A project's lowercased name IS its sync identity. Refuse, before creating anything, a name
 *  that would join another online copy: a stopped one (old files would pour in) or one
 *  differing only by capitals. */
async function projectNameConflict(name: string): Promise<string | null> {
  if (!roots) return null;
  const lower = name.toLowerCase();
  const registry = await readProjectRegistry(roots.personalRoot);
  const stopped = registry.find((e) => e.state === 'stopped' && e.name.toLowerCase() === lower);
  if (stopped) return `A project named "${stopped.name}" was stopped from syncing earlier. Choose a different name.`;
  const clash = [...roots.listProjects().map((p) => p.name), ...registry.map((e) => e.name)]
    .find((n) => n !== name && n.toLowerCase() === lower);
  if (clash) return `A project named "${clash}" already exists. Names can't differ only by capital letters.`;
  return null;
}

// DRAFT (needs the owner's approval before it is shown as final copy): "This folder is already kept in sync another way, so it can't also be added here."
// Until approved, the failure is the general, non-committal sentence below (it asserts no cause).
const MESH_OWNS_ERROR = 'Unable to add this project.';
// DRAFT, as above.
const TURN_ON_ERROR = 'Unable to turn on sync.';
async function meshOwns(folder: string): Promise<boolean> {
  const real = await fs.promises.realpath(folder).catch(() => path.resolve(folder) /* benign: a folder that does not exist yet is compared by its written path */);
  if (overlapsMeshRoot(real) || overlapsMeshRoot(path.resolve(folder))) return true;
  // WHY: the mark of a project the person removed here must not stop them adding it again
  return await hasMeshMarker(real) && !(await deviceSync?.removed?.(real));
}

export async function syncSpacesCreateProject(name: string) {
  const conflict = await projectNameConflict(name);
  if (conflict) return { ok: false as const, error: conflict };
  if (roots && await meshOwns(path.join(roots.projectsRoot, name))) return { ok: false as const, error: MESH_OWNS_ERROR };
  // Re-check: sync can be switched off during the await.
  if (!roots) return { ok: false as const, error: 'Sync is still starting up — try again in a moment' };
  const result = roots.createProject(name);
  if (result.ok) registerProject(name, result.path);
  if (result.ok && oldPullOff) await turnOnAfterSwitch(result.path);
  else if (result.ok && engine) {
    const space = roots.spaces().find(s => s.id === `project:${name}`)!;
    try {
      await engine.addSpace(space);
      const transport = makeTransport();
      await transport.init(space);
      await transport.setRemote(space, await manager!.ensureRemote(space));
      // No initial sync: the folder is empty.
    } catch (err: any) {
      // The project exists either way; later syncs retry and report.
      logFn(`sync-spaces: could not attach "${name}": ${String(err?.message ?? err)}`);
    }
  }
  return result;
}

/** Move an existing folder into ~/YouCoded/Projects/ and sync it. liveCwds comes from the
 *  caller so this module needs no SessionManager. */
export async function syncSpacesImportProject(sourcePath: string, name: string, liveCwds: string[]) {
  // Turning sync on MOVES the folder: a test copy must never take one of the real app's away.
  const outside = testCopyFolderRefusal(sourcePath);
  if (outside) return { ok: false as const, error: outside };
  if (!roots) return { ok: false as const, error: 'Sync is still starting up — try again in a moment' };
  // never synced, and never moved: everything this person owns is in it
  if (path.resolve(sourcePath) === path.resolve(os.homedir())) return { ok: false as const, error: 'Your home folder stays on each device.' };
  // Enable sync on a project that was stopped: the same button and window; it also lifts the stop, for all the devices that had it
  const stopped = (await deviceSync?.stopped?.(sourcePath)) === true;
  const inPlace = await staysPut(sourcePath, name);
  const conflict = stopped && path.basename(sourcePath) === name ? null : await projectNameConflict(name);
  if (conflict) return { ok: false as const, error: conflict };
  if (!roots) return { ok: false as const, error: 'Sync is still starting up — try again in a moment' };
  // WHY the name's stop is lifted only once the press has worked: one that ends in an error must leave the project stopped everywhere
  const liftName = stopped && path.basename(sourcePath) === name;
  const onAgain = async (folder: string): Promise<boolean> => {
    try { await deviceSync?.again?.(folder); } catch (cause) { reportFailure({ what: 'turn sync back on for a stopped project', cause, where: 'sync-spaces.device-sync' }); return false; }
    if (liftName && roots) { await setProjectOnAgain(roots.personalRoot, name); await pushPersonal(); }
    return true;
  };
  // already where a synced project lives: nothing to move
  if (inPlace) {
    if (!stopped) { registerProject(name, sourcePath); await turnOnAfterSwitch(sourcePath); }
    else if (!(await onAgain(sourcePath))) return { ok: false as const, error: TURN_ON_ERROR, path: sourcePath };
    broadcast({ type: 'projects-changed', spaceId: 'projects' });
    return { ok: true as const, path: sourcePath, warnings: [] as string[] };
  }
  // WHY refused before the folder is moved: a folder the project-files sharing already syncs (or one inside or above it) must not become a space of this older sync as well, and moving it would also pull it out from under that sharing
  if ((!stopped && await meshOwns(sourcePath)) || await meshOwns(path.join(roots.projectsRoot, name))) return { ok: false as const, error: MESH_OWNS_ERROR };
  const result = await importProjectFolder({
    sourcePath, name, liveCwds,
    projectsRoot: roots.projectsRoot,
    youcodedRoot: roots.youcodedRoot,
  });
  if (result.ok) registerProject(name, result.path);
  // WHY with the new path: the folder has already moved, so Try again has to start from where it is now
  if (result.ok && stopped && !(await onAgain(result.path))) { broadcast({ type: 'projects-changed', spaceId: 'projects' }); return { ok: false as const, error: TURN_ON_ERROR, path: result.path, warnings: result.warnings }; }
  if (result.ok && oldPullOff) await turnOnAfterSwitch(result.path);
  else if (result.ok && engine && roots) {
    const space = roots.spaces().find(s => s.id === `project:${name}`);
    if (space) {
      try {
        await engine.addSpace(space);
        const transport = makeTransport();
        await transport.init(space);
        await transport.setRemote(space, await manager!.ensureRemote(space));
        void engine.syncSpace(space); // imported content should reach the remote now, not at the next poll
      } catch (err: any) {
        logFn(`sync-spaces: could not attach "${name}": ${String(err?.message ?? err)}`); // as in createProject
      }
    }
  }
  return result;
}

export function getManagedRoots(): ManagedRoots | null { return roots; }
/** Tell the windows the project list changed (a project was renamed, stopped or removed by another device through the Mesh). */
export function notifyProjectsChanged(): void { tellDeviceSync(); broadcast({ type: 'projects-changed', spaceId: 'projects' }); }
