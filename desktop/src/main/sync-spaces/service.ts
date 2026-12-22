// desktop/src/main/sync-spaces/service.ts
// Composition root: owns the singleton ManagedRoots/SpaceManager/Engine and
// exposes the functions IPC + remote-server call. Mirrors the sync-state.ts
// singleton pattern (setSyncService).
import fs from 'fs';
import { selfDeviceName } from './device-registry';
import path from 'path';
import { ManagedRoots } from './managed-roots';
import { SpaceManager, repoNameForSpace } from './space-manager';
import { GitTransport } from './git-transport';
import { SpaceSyncEngine } from './engine';
import { DailyBackup, BackupTarget } from './daily-backup';
import { importProjectFolder } from './import-project';
import { MAX_SYNC_FILE_BYTES, validateSyncName } from './guards';
import { createSyncHubSocket } from '../sync-hub-socket';
import { getGithubClient, GITHUB_AUTH_ERROR_CODE } from '../github-client';
import { makeRepoVisibilityChecker } from './repo-visibility';
import type { LeaseResult, SyncHubEvent } from '../sync-hub-socket';
import { mapLimit } from '../map-limit';
import { readProjectRegistry, ensureProjectEntry, setProjectDisplayName, setProjectStopped, setProjectDescription, markProjectRemoved, readRemovedProjects } from './project-registry';
import { planReconcile, activeManagedSpaces } from './materialization-planner';
import type { SpaceSyncEvent, SyncSpace } from './types';
import { overlapsMeshRoot, hasMeshMarker } from '../mesh/files/mesh-roots';
import { setOldChatSyncOff } from '../conversations/old-sync-flag';
import { backupBranch, backupId, cloudSyncAllowed, recordBackupFailure, recordBackupOk, setBackupRunning } from './backup-lane';
import { reportFailure } from '../report-failure';

let roots: ManagedRoots | null = null;
let manager: SpaceManager | null = null;
let engine: SpaceSyncEngine | null = null;
let backup: DailyBackup | null = null;
let backupTimer: ReturnType<typeof setInterval> | null = null;
let recentEvents: SpaceSyncEvent[] = [];
// Projects removed from every device's lists (ProjectSync/Removed/, project-registry.ts —
// backlog row 10). Held in memory because the lists that read it (folders-service,
// projects-index) are on click paths; refreshed at startup, on every discovery pass (i.e.
// after each Personal pull, which is how an offline device catches up), and on a local remove.
let removedNames = new Set<string>();
/** Names removed by THIS run (see refreshRemoved's WHY). */
const locallyRemoved = new Set<string>();
// Every over-limit file reported this launch, per space. Kept outside the
// last-50 event buffer so the Sync panel can keep telling the user which
// files are not syncing for as long as that is true (the engine reports each
// file once per launch, so the buffer alone would forget it). status() drops
// entries that have since shrunk or been deleted.
const oversizeBySpace = new Map<string, Set<string>>();
let logFn: (m: string) => void = console.log;

// SyncHub: the WebSocket that relays "something changed" signals
// between this account's devices. Held for the enabled lifetime; the engine's
// 120s poll is the fallback when it's down. hubStatus feeds syncSpacesStatus().
let hubSocket: ReturnType<typeof createSyncHubSocket> | null = null;
let hubStatus: 'off' | 'connecting' | 'connected' | 'disconnected' = 'off';

// Durable per-MACHINE id (machineIdentity.id from main.ts), threaded into the hub
// connection so the DO can key this device's sync recency. Null on machines with
// no durable id (dev-only / no built app) — we then connect without a deviceId.
let machineId: string | null = null;

// Per-device sync recency: machineId → epoch-ms of that device's most
// recent successful sync. Seeded from the hub's hello snapshot (sync-map) and
// advanced by each live signal that carries a deviceId + server timestamp. This
// is the field surfaced on getSyncStatus()/status:data so the "Your devices" rows
// can show real recency. Reset on teardown so a stale map never outlives the hub.
let lastSyncByDevice: Record<string, number> = {};
// Read by sync-state.ts's getSyncStatus() and ipc-handlers' buildStatusData()
// (the status:data push) — the two paths SyncPanel reads recency from.
export function getLastSyncByDevice(): Record<string, number> { return lastSyncByDevice; }

/** Max persisted last-sync-that-REACHED-GitHub across this device's spaces
 *  (ms), or null when sync is off / has never contacted the remote. Since
 *  2026-09-16 broadcast() stamps the per-space marker only from a 'synced'
 *  event whose `contacted` is not false — an offline cycle (git-transport's
 *  silent-by-design network failure, spec §13) completes and emits, but no
 *  longer advances this. Corruption and auth failures THROW and
 *  never reach it either. Still the MAX across spaces: one healthy space and
 *  two broken ones read as the healthy one's time — a separate decision
 *  (docs/archive/design/2026-10-05-roadmap-triage/ledger/sync.md), left as it was. */
export function getSelfLastSyncEpochMs(): number | null {
  if (!manager || !roots) return null;
  let max: number | null = null;
  for (const s of roots.spaces()) {
    const t = manager.lastSyncFor(s.id);
    if (t != null && (max === null || t > max)) max = t;
  }
  return max;
}

/** Live: any space's sync currently in flight. */
export function isSyncSpacesSyncing(): boolean {
  return engine?.anySyncing() ?? false;
}

// Auth store facade (marketplace token) wired from main.ts. Read lazily per
// connect so a mid-session sign-in/out takes effect without an app restart.
// Kept as a narrow facade so service.ts doesn't import the whole auth store.
let authStore: { getToken(): string | null } | null = null;
export function setSyncSpacesAuthStore(store: { getToken(): string | null } | null): void {
  authStore = store;
}

// Lease client bridge. The lease client lives in main.ts (it
// needs sessionIdMap via ipc-handlers), but the hub SOCKET lives here — so this
// module exposes a thin passthrough for the client's request() transport, and a
// listener facade to forward the hub's UNSOLICITED lease-events back to the
// client. Both are narrow facades so service.ts never imports the lease client.

// Route a lease op to the hub socket. Returns null when the hub is down (the
// lease client treats null as "no answer" and falls back to its file / never-block).
export function hubLeaseRequest(op: string, sessionId: string, deviceId: string, transferNonce?: string, expectedHolderId?: string): Promise<LeaseResult | null> {
  // Debug: takeover/lease failures are silent by design (never-block), which made
  // "takeover didn't happen" undiagnosable from logs (2026-07-23). Log every op +
  // whether the hub could answer — `null` here means the op had NO delivery path.
  // Elapsed-ms (2026-09-21, deck Q-1 rider): claim-before-open leans on this round
  // trip happening before a resume can show anything, so its real latency needs to
  // be measurable on Destin's devices before that order is committed to.
  if (!hubSocket) {
    console.warn(`[lease] ${op} ${sessionId.slice(0, 8)}: hub socket absent (status=${hubStatus}) — no delivery path, answering null`);
    return Promise.resolve(null);
  }
  const startedAt = Date.now();
  // WHY: the exact caller-provided transfer nonce must survive this facade; a
  // socket reqId only correlates replies, not a final transcript snapshot.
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
// main.ts wires this to leaseClient.handleTakeoverRequest so a hub takeover-request
// reaches the holder. Kept as a facade so service.ts doesn't import the lease client.
export function setSyncSpacesLeaseEventListener(fn: ((ev: LeaseEvent) => void) | null): void { leaseEventListener = fn; }

// The ONE factory for every GitTransport this service creates (engine,
// materialize, create, import) — so the app-token credential provider can
// never be forgotten at a single site. getAuthToken feeds the transport's
// per-call inline credential helper: app/gh token when one exists (cached in
// the client), null otherwise (system credential helper keeps working — the
// no-migration guarantee). Failure-tolerant: a client error means "no token".
function makeTransport(backup = false): GitTransport {
  return new GitTransport({
    // WHY its own repository for the backup (switch-over, old and new never share files): the Mesh keeps each project's history in `.youcoded/sync.git` and moves its `main` there; the old engine commits,
    // resets and moves `main` in the same place, so a push-only backup running there would have changed the Mesh's own history. The backup keeps to `backup.git`; it only READS the project's files.
    ...(backup ? { gitDirName: 'backup.git' } : {}),
    // WHY only the two-way sync: it runs again only when the Mesh no longer does (switch-over rollback, or the Mesh switched off); the backup never writes the Mesh's history
    takeBackFromMesh: !backup,
    deviceName: selfDeviceName(), // the phone's real name, not "localhost" (device-registry)
    getAuthToken: async () => {
      try { return (await getGithubClient()?.getToken())?.token ?? null; }
      catch { return null; }
    },
    // WHY (card #377): the client remembers what `gh` said for ten minutes; git refusing the token is the signal that it may have changed
    onAuthRejected: () => { try { getGithubClient()?.invalidate?.(); } catch { /* benign: nothing was remembered to drop */ } },
    // Thread the service log into the transport so repair() traces (which tier
    // ran, what it deleted) land in the same main-process log as the rest of
    // sync-spaces. Late-bound on purpose: logFn is reassigned by
    // startSyncSpaces, and a direct `log: logFn` would freeze the default.
    log: (m) => logFn(m),
  });
}

// Why: enable(true) racing enable(false) (two windows, or panel double-click)
// would otherwise interleave — the disable stops the half-started engine and
// the resuming start adds watchers to a dead instance. Chaining every
// transition onto the previous one makes toggles strictly sequential.
let transition: Promise<void> = Promise.resolve();

// Cross-device project discovery (2026-07-12). Single-flight + one coalesced
// rerun (mirrors the engine's syncSpace guard) so overlapping triggers (boot,
// hub-connected, Personal-updated) can't race two createProject calls for one name.
let discovering = false;
let discoverAgain = false;

// main.ts wires this to RemoteServer.broadcast so engine events also reach
// remote browser / Android clients. There is NO central push forwarder in this
// app — each emit site fans out to BOTH BrowserWindows and remote clients (see
// how ipc-handlers.ts sends transcript/status pushes via webContents AND
// remoteServer.broadcast). This keeps service.ts free of a remote-server import
// (remote-server imports THIS module, so importing back would be circular).
let remoteBroadcast: ((e: SpaceSyncEvent) => void) | null = null;
// WHY (2026-09-29 one-core R1): the window fan-out used to call Electron's BrowserWindow directly,
// which made everything that imports this file (the native runtime, via getManagedRoots) need
// Electron. Same shape as the remote hand-out above: main.ts wires it at module load, before any
// sync work can start, so no event is ever emitted without it.
let windowBroadcast: ((e: SpaceSyncEvent) => void) | null = null;
export function setSyncSpacesWindowBroadcaster(fn: ((e: SpaceSyncEvent) => void) | null): void {
  windowBroadcast = fn;
}
export function setSyncSpacesRemoteBroadcaster(fn: ((e: SpaceSyncEvent) => void) | null): void {
  remoteBroadcast = fn;
}

// Main-process subscribers (conversations service materializes on 'synced').
// Renderer/remote consumers use the existing window/remote fan-outs; this hook
// exists because main-process modules have no webContents to receive on.
const localListeners = new Set<(e: SpaceSyncEvent) => void>();

export function onSyncSpacesEvent(fn: (e: SpaceSyncEvent) => void): () => void {
  localListeners.add(fn);
  return () => localListeners.delete(fn);
}

function broadcast(e: SpaceSyncEvent): void {
  // Stamp at emit time — the renderer derives "Last synced N min ago" from it,
  // so every stored + fanned-out copy must carry the same timestamp.
  const stamped: SpaceSyncEvent = { ...e, at: Date.now() };
  recentEvents = [...recentEvents.slice(-49), stamped];
  if (stamped.type === 'oversize') {
    const set = oversizeBySpace.get(stamped.spaceId) ?? new Set<string>();
    for (const f of stamped.files) set.add(f);
    oversizeBySpace.set(stamped.spaceId, set);
  }
  // Persist "this space has actually synced" evidence. The engine refuses to
  // emit 'synced' for a space with no remote (it provisions or errors
  // instead), and since 2026-09-16 the event also says whether the cycle
  // REACHED GitHub: an offline cycle completes silently by design
  // and still emits 'synced', but stamping recency from it is what made a
  // device offline for days read "Synced just now" every poll. So the marker
  // — which feeds "Last synced" on the self device row and the Settings row,
  // and gates the panel's green "All synced" — moves only on contact.
  try {
    if (stamped.type === 'synced' && stamped.at && stamped.contacted !== false) manager?.recordSyncSuccess(stamped.spaceId, stamped.at);
  } catch { /* a failed marker write must never block event delivery */ }
  // The GitHub backup's own record (push-only mode): the last upload that landed, and every refusal by code. A failure is also written to the log, once per change, so it is never quiet.
  try { if (backupMode) noteBackupEvent(stamped); } catch (cause) { /* WHY reported, not swallowed: a lost backup record would hide a failed upload; delivery below still goes on */ reportFailure({ what: 'record the GitHub backup result', cause, where: 'sync-spaces.broadcast' }); }
  try { windowBroadcast?.(stamped); } catch { /* window closing */ }
  // Fan out to remote clients too (see comment on remoteBroadcast above).
  try { remoteBroadcast?.(stamped); } catch { /* remote server not up / closing */ }
  // Fan out to main-process subscribers (each isolated — same rationale as the
  // window/remote blocks). Runs BEFORE the hub send so a bad listener can't
  // strand the cross-device signal, and its own try/catch keeps one throwing
  // listener from aborting the rest.
  for (const fn of localListeners) {
    try { fn(stamped); } catch { /* one bad listener must not strand the rest */ }
  }
  // A local push means this account's OTHER devices should pull now — signal
  // the room LAST, isolated in its own try/catch like the fan-outs above:
  // broadcast() is the single fan-out chokepoint invoked from the engine's
  // onEvent, and a hub send must never block or kill local event delivery.
  // Signalling is best-effort anyway — the 120s poll covers any miss. Guard on
  // type + pushed so hub-status / error / pull-only events never recurse into
  // a send.
  try {
    if (stamped.type === 'synced' && stamped.pushed && hubSocket) {
      const space = roots?.spaces().find(s => s.id === stamped.spaceId);
      if (space) hubSocket.sendSignal('space-updated', repoNameForSpace(space));
    }
  } catch { /* best-effort — the poll fallback covers it */ }

  // A Personal pull that APPLIED changes may have added/renamed/stopped registry
  // records — reconcile. Guarded to Personal + updated so it fires only when the
  // registry could have changed; runDiscovery is single-flight so bursts coalesce.
  try {
    if (stamped.type === 'synced' && stamped.updated && roots) {
      const personal = roots.spaces().find((s) => s.kind === 'personal');
      if (personal && stamped.spaceId === personal.id) void runDiscovery();
    }
  } catch { /* discovery is best-effort — boot/connect retries */ }
}

/** Called once from main.ts after app ready. Roots always exist (the picker
 *  needs them); the engine only starts when the user enabled sync.
 *  getBackupTargets is async because the backend config read (getSyncConfig)
 *  is async — the daily backup timer awaits it fresh each cycle. */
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
// WHY a note for rollback (not wired yet): `setOldSyncPullOff(false)` MUST stop a push-only backup engine before old two-way sync starts again (two engines on one repository, one pushing a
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

export function startSyncSpaces(getBackupTargets: () => Promise<BackupTarget[]>, log: (m: string) => void, machineIdArg: string | null = null): Promise<void> {
  // WHY the wrapper: the last sync of the switch-over must wait for this start-up; the body below is unchanged and its first lines still run synchronously (main.ts reads getManagedRoots() right after).
  started = startSyncSpacesBody(getBackupTargets, log, machineIdArg);
  return started;
}
async function startSyncSpacesBody(getBackupTargets: () => Promise<BackupTarget[]>, log: (m: string) => void, machineIdArg: string | null): Promise<void> {
  logFn = log;
  // Stash the durable machineId so startEngine (here AND on a later enable toggle)
  // can hand it to the hub socket for per-device recency keying.
  machineId = machineIdArg;
  roots = new ManagedRoots();
  roots.ensure();
  void refreshRemoved();
  manager = new SpaceManager();
  if (manager.isEnabled() && (!oldPullOff || backupMode)) await startEngine(logFn, backupMode);
  backup = new DailyBackup();
  // runIfDue never throws by contract, but resolving the targets (async config
  // read) can — guard so the hourly timer can never become an unhandled reject.
  const runBackup = async () => {
    try { await backup!.runIfDue(await activeSpaces(), await getBackupTargets(), logFn); }
    catch (e: any) { logFn(`sync-spaces: daily backup check failed: ${String(e?.message ?? e)}`); }
  };
  backupTimer = setInterval(() => { void runBackup(); }, 60 * 60 * 1000);
  (backupTimer as any).unref?.();
  void runBackup();
}

// The spaces the engine should actually run — spaces() minus stopped projects
// (spec §7 single enforcement point). Reads the registry on disk each call;
// cheap (a small dir of tiny files).
async function activeSpaces() {
  if (!roots) return [];
  return activeManagedSpaces(await readProjectRegistry(roots.personalRoot), roots.spaces());
}

// Materialize one registered project this device is missing. ORDERING IS
// LOAD-BEARING: ensureRemote FIRST (uses only the id — a gh-auth
// failure creates NOTHING); createProject makes the empty folder; addSpace makes
// it a live, poll-retriable space BEFORE the first pull (a failed pull leaves a
// recoverable empty space, not an orphan); setRemote + syncSpace's first-sync
// pull adopts origin/main (unborn local main → checkout -B main origin/main).
async function materializeProject(entry: { name: string; repoName: string }): Promise<void> {
  if (!engine || !roots || !manager) return;
  // WHY: the sync identity is the lowercased name, so a local folder whose
  // name differs only by case already syncs this very repo. A second folder
  // would sync into it too, mixing two trees (Linux allows both folders).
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

// Reconcile local projects against the synced registry: materialize missing
// active projects, detach stopped ones (keeping the folder). Reads the registry
// ON DISK — callers ensure freshness (startEngine awaits a Personal pull; the
// broadcast/connected triggers fire after a Personal sync) — rather than syncing
// Personal itself (which would recurse through the broadcast trigger). Never
// throws: a per-project failure becomes an error event and retries next
// boot/connect. Single-flight with one coalesced rerun.
async function runDiscovery(): Promise<void> {
  if (!engine || !roots) return;
  if (discovering) { discoverAgain = true; return; }
  discovering = true;
  try {
    do {
      discoverAgain = false;
      if (!engine || !roots) break;
      await refreshRemoved(); // a remove made on another device arrives with this Personal pull
      const registry = await readProjectRegistry(roots.personalRoot);
      // WHY re-check: sync may have been turned off while the registry was being read.
      if (!engine || !roots) break;
      const localNames = roots.listProjects().map((p) => p.name);
      const liveNames = engine.liveSpaceIds()
        .filter((id) => id.startsWith('project:')).map((id) => id.slice('project:'.length));
      const plan = planReconcile(registry, localNames, liveNames);
      for (const name of plan.toStop) {
        if (!engine) break;
        // 'projects-changed' tells the renderer to refetch its folder/project
        // lists so the detached project's badge updates live (see the event
        // comment in types.ts). Sentinel spaceId 'projects' — NOT the real
        // project id — so it can't mask that space's error/synced dot state.
        // Emitted only on a successful change.
        try { await engine.removeSpace(`project:${name}`); broadcast({ type: 'projects-changed', spaceId: 'projects' }); } // keep the folder
        catch (err: any) { broadcast({ type: 'error', spaceId: `project:${name}`, message: `Could not stop syncing "${name}": ${String(err?.message ?? err)}` }); }
      }
      for (const entry of plan.toMaterialize) {
        if (!engine || !roots) break;
        // Emit AFTER a successful materialize so a project synced from another
        // device shows up in the picker + Project View immediately (dogfood fix,
        // 2026-07-13) instead of only after a manual reopen. Sentinel spaceId
        // 'projects' (see the toStop emit above / types.ts) — a real project id
        // here would land after materializeProject's own error event (syncSpace
        // never throws) and flip the dot to green over a failed first sync.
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
  // Provision-on-demand hook for the engine: every sync cycle for a remote-less
  // space retries repo provisioning through here (poll, debounce, "Sync now"),
  // so a failed enable — gh missing, not signed in — self-heals once the user
  // fixes the cause, instead of staying remote-less until an app restart.
  const ensureProvisioned = async (space: SyncSpace) => {
    // WHY the same in backup mode: old sync gave every project its own private repository, so a project made after the switch needs one too or it would quietly be missing from the backup.
    const url = await manager!.ensureRemote(space);
    await transport.setRemote(space, url);
  };
  // Capture this start's instance locally: if a disable (or another start)
  // supersedes us mid-loop, the module-level `engine` no longer points at `e`
  // and we must stop OUR instance ourselves — otherwise its chokidar watchers
  // leak with nothing left holding a reference to close them.
  // Refuse to sync into a repo that is (or became) public. Cached ~30 min per repo.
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
  // WHY read the list first, then re-check: the registry read is async now, so a disable could land
  // during it; the old synchronous code could not be superseded at this point.
  const initialSpaces = await activeSpaces();
  if (engine !== e) { await e.stop(); return; }
  for (const space of initialSpaces) { // stopped projects never re-added (spec §7 gate)
    if (engine !== e) { await e.stop(); return; } // superseded — clean up and bail (no socket created yet)
    try {
      await e.addSpace(space);
      // Same closure the engine retries with — provisioning here surfaces a
      // failure IMMEDIATELY at enable time (the error event below) instead of
      // waiting for the first sync cycle to discover it.
      await ensureProvisioned(space);
      void e.syncSpace(space); // initial reconcile
    } catch (err: any) {
      log(`sync-spaces: failed to start space ${space.id}: ${String(err?.message ?? err)}`);
      // Keep the typed marker (github-auth): the panel only offers Connect
      // GitHub for a coded sign-in failure (2026-09-16 review F8).
      broadcast({ type: 'error', spaceId: space.id, message: String(err?.message ?? err), errorCode: typeof err?.syncErrorCode === 'string' ? err.syncErrorCode : undefined });
    }
  }

  // Supersession guard: while we were awaiting addSpace above, a disable (or a
  // newer start) may have replaced our engine — the app-boot start isn't
  // chained through `transition`, so it can race a disable/enable pair. A
  // superseded run owns NO global state: it must not create a socket and must
  // not touch hubStatus — the newer run's live socket may already have set it
  // to 'connected', and stamping 'connecting'/'off' here would make
  // syncSpacesStatus() lie until the next disconnect/reconnect. (Our engine
  // was already stopped by whichever transition superseded us.) Everything
  // below the check is synchronous, so it can't be re-raced.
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

  // Cross-device discovery: await a fresh Personal pull so the registry is
  // current, register this device's own projects, then reconcile.
  // The loop above already started Personal's initial sync. Awaiting a second
  // syncSpace call here now waits for that run AND a full follow-up (an
  // in-flight call waits for the rerun it queues), which on a device with a
  // backlog held discovery and SyncHub back for minutes (2026-09-16 review F4).
  // Discovery doesn't need it: it re-runs when that sync lands with changes
  // (broadcast → 'synced' + updated).
  if (engine !== e) return; // disabled meanwhile — bail
  backfillRegistry();
  void runDiscovery();

  // SyncHub: instant "something changed" signals between this
  // account's devices. The 120s poll in the engine stays as the fallback —
  // SyncHub being down never blocks sync, it only makes it less instant.
  hubStatus = 'connecting';
  const spaceForKey = (key: string) =>
    roots!.spaces().find((s) => repoNameForSpace(s) === key) ?? null;
  hubSocket = createSyncHubSocket({
    getToken: () => authStore?.getToken() ?? null,
    deviceName: selfDeviceName(), // the phone's real name, not "localhost" (device-registry)
    // Durable machineId (undefined when this machine has none) — keys the DO's
    // per-device recency map so a relayed signal maps to a "Your devices" row.
    deviceId: machineId ?? undefined,
    onEvent: (ev) => {
      if (ev.type === 'signal') {
        // Recency: a signal carrying the durable deviceId + server
        // timestamp records that peer's most recent sync. Independent of kind so
        // any future signal type still advances recency. Math.max guards against
        // out-of-order replay/live interleaving so recency never moves backwards.
        if (ev.deviceId && ev.at) {
          lastSyncByDevice[ev.deviceId] = Math.max(lastSyncByDevice[ev.deviceId] ?? 0, ev.at);
        }
        if (ev.kind === 'space-updated') {
          // Another device pushed — pull that space now. syncSpace is single-flight
          // + coalescing, so signal bursts and hello-replay dupes are free.
          const space = spaceForKey(ev.spaceKey);
          if (space && engine) void engine.syncSpace(space);
        }
      } else if (ev.type === 'sync-map') {
        // Seed/replace from the hub's hello snapshot — the DO's durable map is
        // authoritative (it already includes every recorded peer signal), so a
        // reconnect starts fully populated rather than rebuilding from live only.
        lastSyncByDevice = ev.map;
      } else if (ev.type === 'connected') {
        hubStatus = 'connected';
        console.log('[lease] hub connected');
        broadcast({ type: 'hub-status', spaceId: 'hub', status: 'connected' });
        // Reconcile-on-connect: pull anything missed while we were offline.
        // WHY async IIFE: activeSpaces() reads the registry off the main thread now (2026-10-22 freeze hunt).
        if (engine && roots) void activeSpaces().then((list) => { if (engine) for (const s of list) void engine.syncSpace(s); }).catch(() => {});
        void runDiscovery(); // retry any project a prior materialize missed; apply stop tombstones
      } else if (ev.type === 'disconnected') {
        hubStatus = 'disconnected';
        console.log('[lease] hub disconnected');
        broadcast({ type: 'hub-status', spaceId: 'hub', status: 'disconnected' });
      } else if (ev.type === 'lease-event') {
        // DO-pushed lease notification (released/taken/takeover-request). Forward
        // to main.ts's listener (the lease client filters by held session).
        console.log(`[lease] hub event received: ${JSON.stringify({ ...ev, type: undefined })}`);
        leaseEventListener?.(ev);
      }
    },
  });
  hubSocket.setDesired(true);
}

// Tear the SyncHub socket down. setDesired(false) stops its reconnect loop
// BEFORE destroy() closes the current socket, so no retry fires after teardown.
// Matches where `engine` is nulled — the hub belongs to the engine's lifetime.
function teardownHub(): void {
  hubSocket?.setDesired(false);
  hubSocket?.destroy();
  hubSocket = null;
  hubStatus = 'off';
  // Drop the recency map with the socket — a stale map must not outlive the hub
  // (sign-out / disable). The next connect's hello re-seeds it authoritatively.
  lastSyncByDevice = {};
}

export async function stopSyncSpaces(): Promise<void> {
  if (backupTimer) clearInterval(backupTimer);
  stopBackupSweep();
  teardownHub();
  try {
    await engine?.stop();
  } finally {
    engine = null;
    // WHY: SpaceManager writes sync-spaces.json asynchronously (2026-09-24,
    // blocking-call batch B6). Without this flush, quitting within milliseconds
    // of a change — e.g. turning sync off — could drop that write. In `finally`
    // so a failing engine stop can't skip it; after stop() so the last-sync
    // times recorded by syncs that finish during stop are included.
    await manager?.flush().catch(() => {});
  }
}

// Cheap SYNCHRONOUS "is sync on?" check. Reads the same enable flag
// syncSpacesStatus() exposes, without the async project-registry read that
// function does. Used by the CC SessionStart lease-acquire gate so we don't take
// a lease (+ 30s renew timer + Personal/Leases writes) for users who never
// enabled sync — leases only coordinate CROSS-DEVICE writers, which only exist
// once a conversation is actually synced.
export function isSyncSpacesEnabled(): boolean {
  return !oldPullOff && (manager?.isEnabled() ?? false);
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
        // Persisted "has ever completed a real sync" marker (ms epoch or null).
        // The panel's status ladder gates green on this — a device that has
        // never synced must read as hydrating/setting-up, never "All synced".
        lastSyncAt: manager?.lastSyncFor(s.id) ?? null,
        // Read-time overlay: synced display name + lifecycle state.
        displayName: rec?.displayName ?? name,
        // Read-time overlay: peers pick up a description written on another
        // device without any local write. UNLIKE displayName above (which
        // falls back to the space's own name), an unset description falls
        // back to null, not to any name-shaped default.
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
    // WHY async + bounded (2026-10-22 freeze hunt): one statSync per reported file ran on the main
    // thread inside every syncspaces:status poll. Nothing is cached, so the answer is as fresh as before.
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
  // Not awaited: a sync never throws, so waiting only made rename/stop/description
  // hang until the upload finished — longer still now that a call made mid-sync
  // waits for the follow-up run (2026-09-16 review F4).
  if (personal) void engine.syncSpace(personal); // push the registry change to peers
}

/** Rename = change the SYNCED display name only (no folder move). Propagates via
 *  the Personal space; peers relabel via the read-time overlay in the status
 *  payload. */
export async function syncSpacesRenameProject(name: string, displayName: string) {
  if (!roots) return { ok: false as const, error: 'Sync is still starting up — try again in a moment' };
  await setProjectDisplayName(roots.personalRoot, name, repoNameFor(name), displayName);
  await pushPersonal();
  return { ok: true as const };
}

/** Describe = change the SYNCED description only. Propagates via the Personal
 *  space; peers pick it up through the read-time overlay above. */
export async function syncSpacesSetProjectDescription(name: string, description: string) {
  if (!roots) return { ok: false as const, error: 'Sync is still starting up — try again in a moment' };
  await setProjectDescription(roots.personalRoot, name, repoNameFor(name), description);
  await pushPersonal();
  return { ok: true as const };
}

/** Re-read the removed-projects markers; tell the renderer to refetch its lists if the set
 *  changed, so a project removed on another device leaves the switcher and picker live. */
async function refreshRemoved(): Promise<void> {
  if (!roots) return;
  // WHY the union with this run's own removes (final review F31): a read that began before a remove
  // finished would otherwise overwrite the set without it, and the project showed again until the
  // next pass. Markers are never taken back, so a name this device removed stays removed.
  const next = new Set([...(await readRemovedProjects(roots.personalRoot)), ...locallyRemoved]);
  const changed = next.size !== removedNames.size || [...next].some((n) => !removedNames.has(n));
  removedNames = next;
  if (changed) broadcast({ type: 'projects-changed', spaceId: 'projects' });
}

/** True when this synced project was removed from every device's lists. */
export function isRemovedProject(name: string): boolean {
  return removedNames.has(name);
}

/** The project's GitHub page — the backup the app leaves in place when a project is removed.
 *  Only this device's own remote for it: null when this device never synced it.
 *  WHY no guessed address any more (final review F32): the fallback built a link from the account
 *  and the project's derived repository name, which 404s for a project whose backup was never
 *  created — a button that opens a "not found" page. A missing link is the honest answer; the
 *  device that synced it still shows one. Only ever a link: the app never calls GitHub to delete. */
function githubPageFor(name: string): string | null {
  const own = manager?.remoteFor(`project:${name}`);
  if (own && /^https:\/\/github\.com\//.test(own)) return own.replace(/\.git$/, '');
  return null;
}

/** Remove a synced project = stop syncing it on every device AND take it off every device's
 *  lists (Destin, project-switcher-1 PQ-1: "stop syncing on all devices, remove from list on
 *  all devices"). The stop is the existing permanent tombstone; the removed marker rides the
 *  same Personal push. Every device KEEPS its copy of the folder and its files, and the
 *  GitHub backup is never touched — the confirm and Backup & Sync say so, with a link. */
export async function syncSpacesRemoveProject(name: string) {
  if (!roots) return { ok: false as const, error: 'Sync is still starting up — try again in a moment' };
  // WHY this order (final review F7): the stop used to be written first and the removed marker
  // second, so a marker that failed — a disk error, or a name the marker writer rejects — left the
  // stop already on its way to every device while this one kept the project attached and listed.
  // A name the registry would refuse is turned away before anything is written; and once the stop
  // is written, it is ALWAYS pushed and this device detached, whatever happens to the marker. The
  // worst case is then exactly "Stop syncing" (a state the app already has), said plainly, and
  // Remove again finishes the job. Nothing here deletes a file or touches GitHub.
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
  tellDeviceSync();
  broadcast({ type: 'projects-changed', spaceId: 'projects' });
  if (!marked) return { ok: false as const, error: "Syncing stopped on all your devices, but the project couldn't be taken off your lists. Try again." };
  return { ok: true as const };
}

/** Stop syncing = tombstone the registry record, push it, then detach the live
 *  space locally while KEEPING the folder. The activeSpaces() gate
 *  keeps it detached on every future boot; the tombstone stops peers from
 *  re-materializing and detaches their live space via runDiscovery's toStop. */
export async function syncSpacesStopProject(name: string) {
  if (!roots) return { ok: false as const, error: 'Sync is still starting up — try again in a moment' };
  await setProjectStopped(roots.personalRoot, name, repoNameFor(name));
  await pushPersonal();
  if (engine) await engine.removeSpace(`project:${name}`);
  tellDeviceSync();
  return { ok: true as const };
}

/** The error an enable gets while the old pull is off. WHY an empty message: the Settings panel prints `plainMessage(err)` of a rejected enable, which for an empty message is its own existing "Something went wrong." line, so no new sentence is added; `code` is for code and tests. */
export class OldSyncPausedError extends Error { readonly code = 'old-sync-paused'; constructor() { super(''); this.name = 'OldSyncPausedError'; } }

export async function syncSpacesEnable(enabled: boolean) {
  // WHY refused BEFORE anything is saved (review): with the pull off, "on" would be persisted and shown while nothing syncs, and a person would believe chats are backed up. Turning it off stays allowed.
  if (enabled && oldPullOff) throw new OldSyncPausedError();
  manager!.setEnabled(enabled);
  // Chain this toggle onto the previous one (see `transition` comment above).
  // The .catch() keeps a failed earlier transition from poisoning every later
  // toggle — its error was already reported to the caller who triggered it.
  const run = transition.catch(() => { /* previous transition already surfaced its error */ }).then(async () => {
    if (enabled && !engine && !oldPullOff) await startEngine(logFn);
    if (!enabled && engine) {
      // Null BEFORE stopping so any still-in-flight start (the app-boot one
      // isn't chained through `transition`) sees the supersession immediately
      // and cleans up its own instance instead of watching a dead engine.
      const current = engine;
      engine = null;
      teardownHub(); // stop cross-device signalling too — the engine is going away
      await current.stop();
      // Turning sync off emitted nothing, so status-driven UI (the Settings gear's
      // red dot, project dots) kept showing the last error (2026-09-16 review F6).
      broadcast({ type: 'projects-changed', spaceId: 'projects' });
    }
  });
  transition = run;
  await run;
  return syncSpacesStatus();
}

export async function syncSpacesSyncNow(spaceId?: string): Promise<{ ok: boolean; reason?: string }> {
  if (oldPullOff && !backupMode) return { ok: false, reason: 'old-sync-paused' }; // WHY: nothing would sync, so "ok" would be a lie
  // spaceId narrows to one space (the Project View hero's "Sync now" button);
  // no arg keeps the SyncPanel's existing sync-everything behavior.
  // Resolves when the requested syncs have FINISHED (engine.syncSpace never
  // throws). It used to resolve at once, so the panel's "Syncing…" state
  // cleared before git even started and "Try again" looked dead (2026-09-16).
  // The outcome itself still arrives as a synced/error event.
  const eng = engine;
  const r = roots;
  if (eng && r) {
    await Promise.allSettled(r.spaces()
      .filter((s) => !spaceId || s.id === spaceId)
      .map((s) => eng.syncSpace(s)));
  }
  return { ok: true };
}

// Bounded variant of syncSpacesSyncNow for the takeover handoff barrier
// (2026-07-18 investigation §3.2): the holder's flush and the requester's
// pre-materialize pull must not return before the final turn reached the space,
// but a handoff must never hard-block on a slow network either — on timeout we
// resolve anyway and the push keeps running in the background.
export async function syncSpacesSyncNowAwaited(spaceId: string, timeoutMs: number): Promise<void> {
  if (!roots?.spaces().some((s) => s.id === spaceId)) return; // no arg would mean "sync everything"
  await Promise.race([
    syncSpacesSyncNow(spaceId),
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}

// ---- device sync (the Mesh) and projects -----------------------------------------------------------------------------------
// WHY set from outside: after the switch the Mesh keeps projects in step and this module only backs them up; it cannot import the running Mesh.
export interface DeviceSyncProjects { turnOn(folder: string): Promise<unknown>; reconcile(): Promise<void> }
let deviceSync: DeviceSyncProjects | null = null;
const deviceSyncFailed = (cause: unknown): void => reportFailure({ what: 'keep a project in step with the other devices (the next start tries again)', cause, where: 'sync-spaces.device-sync' });
export function setDeviceSyncProjects(d: DeviceSyncProjects | null): void { deviceSync = d; tellDeviceSync(); }
function tellDeviceSync(): void { void deviceSync?.reconcile().catch(deviceSyncFailed); }
/** The project folders as the screens show them: `on` = synced, `off` = stopped or removed. `on` only for a device that had GitHub sync turned on: a folder that was never synced is not synced now. */
export async function syncedProjectFolders(): Promise<{ on: string[]; off: string[] }> {
  if (!roots) return { on: [], off: [] };
  const all = roots.spaces().filter((s) => s.kind === 'project');
  const live = new Set((await activeSpaces()).map((s) => s.id));
  return { on: githubSyncConfigured() ? all.filter((s) => live.has(s.id)).map((s) => s.root) : [], off: all.filter((s) => !live.has(s.id)).map((s) => s.root) };
}
/** A project turned on after the switch: backed up to GitHub one way, and kept in step by the Mesh. WHY never the two-way setup below: it made a second syncing history beside the backup's own. */
async function turnOnAfterSwitch(folder: string): Promise<void> {
  await syncBackupSpacesNow();
  await deviceSync?.turnOn(folder).catch(deviceSyncFailed);
}

// Register a project so peers can discover it. repoName is derived purely from
// the id, so ensureProjectEntry writes the same file on every device (§8).
function registerProject(name: string, root: string): void {
  if (!roots) return;
  ensureProjectEntry(roots.personalRoot, {
    name,
    repoName: repoNameForSpace({ id: `project:${name}`, kind: 'project', root }),
  });
}

// One-time on enable: register every project already on this device so
// pre-existing / sync-was-off projects enter the registry. Idempotent
// (ensureProjectEntry is create-if-absent — no churn, no clobber).
//
// ISOLATE each registration (review #2): registerProject → ensureProjectEntry
// THROWS on a name isSafeName rejects. `listProjects()` returns ANY directory on
// disk, and macOS/Linux permit folder names Windows can't (`notes:2026`, a
// trailing space, …). An un-isolated throw here propagated out of startEngine,
// so discovery never ran and SyncHub never connected for the whole session while
// basic space sync (which started earlier) made it LOOK fine. A bad name just
// can't be a registry filename — skip it and keep going; create/import stay
// strict (their names are validateSyncName-gated, so they never throw here).
function backfillRegistry(): void {
  if (!roots) return;
  for (const p of roots.listProjects()) {
    try { registerProject(p.name, p.path); }
    catch (err: any) { logFn(`sync-spaces: skipped registering "${p.name}" (unsafe name): ${String(err?.message ?? err)}`); }
  }
}

/** WHY: a project's name IS its sync identity, lowercased (repoNameForSpace).
 *  Refuse, before anything is created, a name that would silently join another
 *  project's online copy: one the user stopped syncing (stopping is permanent,
 *  and the old files would pour into the new folder), or one that differs from
 *  an existing project only by capital letters (the two would mix files). */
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
async function meshOwns(folder: string): Promise<boolean> {
  const real = await fs.promises.realpath(folder).catch(() => path.resolve(folder) /* benign: a folder that does not exist yet is compared by its written path */);
  return overlapsMeshRoot(real) || overlapsMeshRoot(path.resolve(folder)) || await hasMeshMarker(real);
}

export async function syncSpacesCreateProject(name: string) {
  const conflict = await projectNameConflict(name);
  if (conflict) return { ok: false as const, error: conflict };
  if (roots && await meshOwns(path.join(roots.projectsRoot, name))) return { ok: false as const, error: MESH_OWNS_ERROR };
  // WHY re-check: the conflict check awaits; sync can be switched off meanwhile, nulling roots.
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
      // No initial syncSpace here: a freshly created folder is empty — the
      // first file change (debounce) or the 2-minute poll drives the first sync.
    } catch { /* engine events surface the failure */ }
  }
  return result;
}

/** Spec §3 import flows: move an existing folder into ~/YouCoded/Projects/ and
 *  make it a synced space. liveCwds comes from the caller (ipc-handlers /
 *  remote-server own the SessionManager) so this module stays free of a
 *  session-manager import. Unlike createProject, an imported folder HAS
 *  content — kick an immediate syncSpace instead of waiting for the poll. */
export async function syncSpacesImportProject(sourcePath: string, name: string, liveCwds: string[]) {
  if (!roots) return { ok: false as const, error: 'Sync is still starting up — try again in a moment' };
  const conflict = await projectNameConflict(name);
  if (conflict) return { ok: false as const, error: conflict };
  if (!roots) return { ok: false as const, error: 'Sync is still starting up — try again in a moment' };
  // WHY refused before the folder is moved: a folder the project-files sharing already syncs (or one inside or above it) must not become a space of this older sync as well, and moving it would also pull it out from under that sharing
  if (await meshOwns(sourcePath) || await meshOwns(path.join(roots.projectsRoot, name))) return { ok: false as const, error: MESH_OWNS_ERROR };
  const result = await importProjectFolder({
    sourcePath, name, liveCwds,
    projectsRoot: roots.projectsRoot,
    youcodedRoot: roots.youcodedRoot,
  });
  if (result.ok) registerProject(name, result.path);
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
      } catch { /* engine error events surface the failure (same contract as createProject) */ }
    }
  }
  return result;
}

export function getManagedRoots(): ManagedRoots | null { return roots; }
/** Tell the windows the project list changed (a project was renamed, stopped or removed by another device through the Mesh). */
export function notifyProjectsChanged(): void { tellDeviceSync(); broadcast({ type: 'projects-changed', spaceId: 'projects' }); }
