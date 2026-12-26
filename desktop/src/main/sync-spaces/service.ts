// desktop/src/main/sync-spaces/service.ts
// Composition root: owns the singleton ManagedRoots/SpaceManager/Engine and exposes the
// functions IPC and remote-server call.
import fs from 'fs';
import { selfDeviceName } from './device-registry';
import path from 'path';
import { ManagedRoots } from './managed-roots';
import { SpaceManager, repoNameForSpace } from './space-manager';
import { GitTransport } from './git-transport';
import { SpaceSyncEngine } from './engine';
import { DailyBackup, BackupTarget, BackupRunResult } from './daily-backup';
import { importProjectFolder } from './import-project';
import { MAX_SYNC_FILE_BYTES, validateSyncName } from './guards';
import { createSyncHubSocket } from '../sync-hub-socket';
import { getGithubClient } from '../github-client';
import { makeRepoVisibilityChecker } from './repo-visibility';
import type { LeaseResult, SyncHubEvent } from '../sync-hub-socket';
import { mapLimit } from '../map-limit';
import { readProjectRegistry, ensureProjectEntry, setProjectDisplayName, setProjectStopped, setProjectDescription, markProjectRemoved, readRemovedProjects } from './project-registry';
import { planReconcile, activeManagedSpaces } from './materialization-planner';
import type { SpaceSyncEvent, SyncSpace } from './types';

let roots: ManagedRoots | null = null;
let manager: SpaceManager | null = null;
let engine: SpaceSyncEngine | null = null;
let backup: DailyBackup | null = null;
let backupTimer: ReturnType<typeof setInterval> | null = null;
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
function makeTransport(): GitTransport {
  return new GitTransport({
    deviceName: selfDeviceName(), // the phone's real name, not "localhost"
    getAuthToken: async () => {
      try { return (await getGithubClient()?.getToken())?.token ?? null; }
      catch { return null; }
    },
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

/** Called once from main.ts after app ready. Roots always exist (the picker needs them); the
 *  engine starts only with sync enabled. */
export async function startSyncSpaces(getBackupTargets: () => Promise<BackupTarget[]>, log: (m: string) => void, machineIdArg: string | null = null): Promise<void> {
  logFn = log;
  // Set before startEngine, which also runs on a later enable toggle.
  machineId = machineIdArg;
  roots = new ManagedRoots();
  roots.ensure();
  void refreshRemoved();
  manager = new SpaceManager();
  if (manager.isEnabled()) await startEngine(logFn);
  backup = new DailyBackup();
  // runIfDue never throws, but resolving targets can; guard the timer.
  const runBackup = async () => {
    try { await backup!.runIfDue(await activeSpaces(), await getBackupTargets(), logFn); }
    catch (e: any) { logFn(`sync-spaces: daily backup check failed: ${String(e?.message ?? e)}`); }
  };
  backupTimer = setInterval(() => { void runBackup(); }, 60 * 60 * 1000);
  (backupTimer as any).unref?.();
  void runBackup();
}

/**
 * "Back up now": copy every space to the given destinations. Never throws: a backup that
 * cannot start answers ok:false so the caller does not report "finished".
 */
export async function syncSpacesBackupNow(targets: BackupTarget[]): Promise<BackupRunResult> {
  if (!backup) return { ok: false, failures: targets.map((target) => ({ target, message: 'The backup service is still starting up.' })) };
  try { return await backup.runNow(await activeSpaces(), targets, logFn); }
  catch (e: any) { return { ok: false, failures: targets.map((target) => ({ target, message: String(e?.message ?? e) })) }; }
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

async function startEngine(log: (m: string) => void): Promise<void> {
  const transport = makeTransport();
  // Every sync cycle of a remote-less space retries provisioning, so a failed enable heals
  // once the cause is fixed.
  const ensureProvisioned = async (space: SyncSpace) => {
    const url = await manager!.ensureRemote(space);
    await transport.setRemote(space, url);
  };
  // Refuse to sync into a public repo. Cached per repo.
  const checkVisibility = makeRepoVisibilityChecker((method, apiPath) => {
    const c = getGithubClient();
    if (!c) throw new Error('no github client');
    return c.api(method, apiPath);
  });
  const verifyBeforeSync = async (space: SyncSpace) => {
    const url = manager!.remoteFor(space.id);
    if (url) await checkVisibility(url);
  };
  const e = new SpaceSyncEngine(transport, { onEvent: broadcast, ensureProvisioned, verifyBeforeSync });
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
  return manager?.isEnabled() ?? false;
}

// ---- IPC-facing functions (also used by remote-server cases) ----
export async function syncSpacesStatus() {
  const registry = roots ? await readProjectRegistry(roots.personalRoot) : [];
  const byName = new Map(registry.map((e) => [e.name, e]));
  return {
    enabled: manager?.isEnabled() ?? false,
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
        state: rec?.state ?? (s.kind === 'project' ? 'active' : undefined),
      };
    }) ?? [],
    recentEvents,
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
  await setProjectStopped(roots.personalRoot, name, repoNameFor(name));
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
  broadcast({ type: 'projects-changed', spaceId: 'projects' });
  if (!marked) return { ok: false as const, error: "Syncing stopped on all your devices, but the project couldn't be taken off your lists. Try again." };
  return { ok: true as const };
}

/** Stop syncing: tombstone the registry record, push it, detach the live space, KEEP the
 *  folder. Peers detach theirs through discovery. */
export async function syncSpacesStopProject(name: string) {
  if (!roots) return { ok: false as const, error: 'Sync is still starting up — try again in a moment' };
  if (validateSyncName(name) !== null) return { ok: false as const, error: "This project's name can't be used by sync, so it couldn't be stopped. Nothing was changed." };
  try {
    await setProjectStopped(roots.personalRoot, name, repoNameFor(name));
  } catch (err: any) {
    logFn(`sync-spaces: could not stop "${name}": ${String(err?.message ?? err)}`);
    return { ok: false as const, error: "Couldn't stop syncing this project. Try again." };
  }
  await pushPersonal();
  if (engine) await engine.removeSpace(`project:${name}`);
  return { ok: true as const };
}

export async function syncSpacesEnable(enabled: boolean) {
  if (!manager) throw new Error('Sync is still starting up — try again in a moment');
  manager.setEnabled(enabled);
  // Chained (see `transition`); the .catch keeps one failure from poisoning later toggles.
  const run = transition.catch(() => { /* previous transition already surfaced its error */ }).then(async () => {
    if (enabled && !engine) await startEngine(logFn);
    if (!enabled && engine) {
      // Null BEFORE stopping so an in-flight boot start sees it was superseded.
      const current = engine;
      engine = null;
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

export async function syncSpacesSyncNow(spaceId?: string) {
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

export async function syncSpacesCreateProject(name: string) {
  const conflict = await projectNameConflict(name);
  if (conflict) return { ok: false as const, error: conflict };
  // Re-check: sync can be switched off during the await.
  if (!roots) return { ok: false as const, error: 'Sync is still starting up — try again in a moment' };
  const result = roots.createProject(name);
  if (result.ok) registerProject(name, result.path);
  if (result.ok && engine) {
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
  if (!roots) return { ok: false as const, error: 'Sync is still starting up — try again in a moment' };
  const conflict = await projectNameConflict(name);
  if (conflict) return { ok: false as const, error: conflict };
  if (!roots) return { ok: false as const, error: 'Sync is still starting up — try again in a moment' };
  const result = await importProjectFolder({
    sourcePath, name, liveCwds,
    projectsRoot: roots.projectsRoot,
    youcodedRoot: roots.youcodedRoot,
  });
  if (result.ok) registerProject(name, result.path);
  if (result.ok && engine && roots) {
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
