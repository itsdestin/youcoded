// The ONE entry the app's boot paths call (main.ts and headless-boot.ts): `startMeshIfEnabled(...)`.
//
// WHY A SEPARATE FILE: main.ts, headless-boot.ts and remote-shim.ts have line budgets (tests/size-warnings-config.test.ts), so the
// wiring lives here and each boot path adds a single guarded call. This file imports only config.ts (a tiny file that
// reads one optional file) until the switch says yes; the service, crypto and socket code load lazily after that.
//
// When the switch is OFF this returns null having done nothing but read `<userData>/mesh-switch.json` (and found nothing):
// no folder, no file, no socket, no timer.
import { hasHost, onHostEvent } from '../headless/host-bridge';
import { chatRootDirs } from './chat-roots';
import { appAutomationMesh } from './automations-port';
import os from 'os';
import path from 'path';
import { meshSwitch, readSuperHostSetting, writeSuperHostSetting } from './config';
import type { SafeStorageLike } from './keystore';
import { log } from '../logger';
import { IPC } from '../../shared/backend-contract';
import { MESH_RELAY_URL, trialRelayUrl } from './relay-url';
import { liveStops, projectKey } from './control/settings';
import { NativeHome } from '../native-home';
import { chatsearchDir } from '../chatsearch-index/index-store';
import { noteMeshStarting, setMeshStartFailed, setMeshStartTrouble } from './active';
import { troubleFrom } from '../headless/superhost-health';
import { startReason } from './start-reason';
import { trailingThrottle } from './trailing-throttle';
import { moveHost } from './move-bridge';
import { setMoveProbe, setSuperHostRole } from './super-host-role';
import { AgyStore } from '../agy/store';
import type { MeshChatKind } from '../../shared/mesh-chat-kind';
import { firstDeviceName } from '../sync-spaces/device-registry';

export interface MeshBootInput {
  userData: string;
  safeStorage: SafeStorageLike;
  packaged: boolean;
  /** Platform word for the roster entry (the phone's backend passes 'android'; default is this OS). */
  platform?: string;
  /** The host's own statement of what holds the secrets key (headless only). When given it OVERRIDES the shim's backend answer: the mesh
   *  never trusts a hard-coded 'android_keystore' (review finding 10). */
  secretStoreBackend?: () => string;
  /** Headless only: tell the phone app's page (no payload) that there may be a notice to ask for. The desktop reaches its windows through the channel table instead (active.ts). */
  push?: (channel?: string, payload?: unknown) => void;
  /** Can this device start a separate program (git)? Default true. The phone-without-programs build (iPhone) passes false; see MeshServiceOptions.canRunPrograms. */
  canRunPrograms?: boolean;
  /** Is GitHub cloud sync available on this device? Default true. False: the GitHub backup push never starts and the restore answers `not-available`. */
  cloudSync?: boolean;
  /** TEST SEAM: replaces the startup check of the curves (a failing crypto). Never set by the app. */
  curveCheck?: () => boolean;
}
/** Methods are called on the original object (a plain spread would lose `this`). */
const hostBound = (s: SafeStorageLike): SafeStorageLike => ({ isEncryptionAvailable: () => s.isEncryptionAvailable(), encryptString: (v) => s.encryptString(v), decryptString: (v) => s.decryptString(v) });
export interface MeshHandle { stop(): Promise<void> }
/** The super-host launcher (headless/superhost-main.ts) sets these two; nobody else does. Both are honoured ONLY in test mode (never in a shipped build, whatever the environment says) and need the Mesh switch. */
const KEEPER_ENV = 'YOUCODED_MESH_KEEPER';
const SUPERHOST_SOCKET_ENV = 'YOUCODED_SUPERHOST_SOCKET';
/** Set ONLY by the windowless super-host launcher (superhost-main.ts). Not a test switch: it is how a box that is not yet a super-host (setup, before pairing) already gets the super-host key rule. */
const LAUNCHER_ENV = 'YOUCODED_SUPERHOST_LAUNCHER';
/** The installed desktop app on Linux (not the windowless launcher itself, not a phone, not a development run). */
const bootServiceApplies = (i: MeshBootInput): boolean => i.packaged && (i.platform ?? process.platform) === 'linux' && process.env[LAUNCHER_ENV] !== '1';

/** Does this process follow the super-host key rule (OS keeper, else an owner-only key file)? A phone never does. */
async function superHostKeyRule(i: MeshBootInput): Promise<boolean> {
  if ((i.platform ?? process.platform) === 'android') return false;
  if (process.env[LAUNCHER_ENV] === '1' || (await readSuperHostSetting(i.userData))) return true;
  // WHY: keys left in the key file by a role that has ended must still open (and then move back under the keeper)
  return (await (await import('./keystore')).storedKeyKind(path.join(i.userData, 'mesh')).catch(() => null /* benign: a damaged file is reported by the start itself */)) === 'key-file';
}

/** The running Mesh of this process (null when off or stopped). WHY here: the desktop's quit sequence has no handle (main.ts keeps none), so it asks this module to stop it. */
let running: MeshHandle | null = null;
/** Stop the Mesh at quit, never waiting longer than `ms` (a wedged save must not keep the app from closing). A quit therefore does not land in the middle of a save or a repack by default. */
export async function stopMeshForQuit(ms: number): Promise<void> {
  const h = running; if (!h) return;
  // (a quit with no close window still gives what was just written a moment to leave)
  await sentBeforeQuit(false);
  runningSvc?.appQuitting();
  await Promise.race([h.stop(), new Promise<void>((r) => { const t = setTimeout(r, ms); t.unref?.(); })]);
}

/** Wait briefly for chat lines on their way; with `ask`, true when the close window should say some did not sync. Never throws, never blocks a quit. */
export async function sentBeforeQuit(ask: boolean): Promise<boolean | 'files'> {
  const svc = runningSvc; if (!svc) return false;
  try {
    const q = await import('./quit-sync');
    if (ask) return await q.warnAtQuit(svc.quitPort());
    await q.waitForSent(svc.quitPort()); return false;
  } catch (cause) { log('WARN', 'Mesh', 'quit-check-failed', { why: String(cause).slice(0, 80) }); return false; }
}
/** The running service and the folders the one-time import reads (set while the Mesh runs). WHY here: the switch-over (switchover/boot.ts) starts the Mesh through this file and then imports into it. */
let runningSvc: import('./service').MeshService | null = null;
/** The automations engine's view of the Mesh (automations-port.ts). */
export const automationMesh = (): import('./automations-port').AutomationMesh => appAutomationMesh(() => runningSvc, startAsked);
let tellStartAsked: (i: MeshBootInput) => void;
const startAsked = new Promise<MeshBootInput>((resolve) => { tellStartAsked = resolve; });
export const runningMeshForImport = async (): Promise<{ svc: import('./service').MeshService; chatRoots: Array<{ runtime: MeshChatKind; dir: string }>; oldSyncConversationsDir?: string } | null> => {
  if (!runningSvc) return null;
  const personal = (await import('../sync-spaces/service')).getManagedRoots()?.personalRoot;
  return { svc: runningSvc, chatRoots: chatRootDirs(), oldSyncConversationsDir: personal ? path.join(personal, 'Conversations') : undefined };
};

/** WHY a wrapper: with the switch on, the SAVED PHASE decides whether and when the Mesh starts (old and new sync never run together); `runSwitchover` starts it through `startMeshNow` at the right step. */
export function startMeshIfEnabled(i: MeshBootInput): Promise<MeshHandle | null> {
  tellStartAsked(i);
  const run = startIfSwitchedOn(i); noteMeshStarting(run); return run;
}
async function startIfSwitchedOn(i: MeshBootInput): Promise<MeshHandle | null> {
  const sw = await meshSwitch({ userData: i.userData, packaged: i.packaged });
  if (!sw.on) return null;
  if (bootServiceApplies(i)) {
    // WHY before anything is read: two copies must never write one device's Mesh data, and two devices must not both work these chats (boot-service.ts)
    const bs = await import('./boot-service'); const at = bs.bootServiceInput(i.userData);
    // WHY the app's own unit goes too: left enabled, a restart would run it beside the typed one
    if (await bs.typedSuperHostIsOn(at)) { await bs.setBootService(at, false); log('INFO', 'Mesh', 'left-off', { reason: 'typed-super-host-on-this-account' }); return null; }
    if (!(await bs.takeOverFromBootService(at))) { log('WARN', 'Mesh', 'left-off', { reason: 'windowless-super-host-did-not-stop' }); setMeshStartFailed(true); return null; }
    if (!sw.testMode) await bs.setBootService(at, await readSuperHostSetting(i.userData));
  }
  // WHY first of all (before the key store, the switch-over phase file, any folder): a runtime whose Ed25519/X25519 do not work cannot pair or talk, so the Mesh does not half-start; the reason is named in mesh:state
  if (!(i.curveCheck ?? (await import('./crypto/self-check')).curvesWork)()) { log('INFO', 'Mesh', 'refused', { reason: 'crypto-unavailable' }); setMeshStartFailed(true, 'crypto-unavailable'); return null; }
  // WHY before the switch-over runs: the backup push starts inside it, and the restore reads the same answer
  (await import('../sync-spaces/backup-lane')).setCloudSyncAllowed(i.cloudSync !== false);
  // WHY the marker is read first: a phone that lost its key and was restarted before it was paired again must still say so
  { const kl = await import('./key-loss'); if (await kl.readNeedsRepair(i.userData)) (await import('./active')).setNeedsRepair(true, i.userData); }
  // WHY asked before anything is written: a device with no real secret store REFUSES and creates NOTHING (not even the switch-over phase file); the same check runs again inside the start.
  // WHY skipped for a super-host: it never refuses for want of a keeper (the key file stands in); the same rule runs inside the start below, which also reports a lost key
  if (await superHostKeyRule(i)) return runSwitchover2(i);
  try {
    const { insecureTestSealer, safeStorageSealer, MeshKeyStoreRefused } = await import('./keystore');
    try { if (!(sw.testMode && process.env.YOUCODED_MESH_KEYSTORE !== 'os')) safeStorageSealer(i.secretStoreBackend ? { ...hostBound(i.safeStorage), getSelectedStorageBackend: i.secretStoreBackend } : i.safeStorage); else insecureTestSealer({ testMode: true }); }
    catch (e) {
      if (e instanceof MeshKeyStoreRefused) {
        // WHY (phone, DECISIONS §2): the Keystore key that sealed this phone's Mesh key is gone. Never a silent new identity: the old key file is removed, the app is told, and the Mesh starts UNPAIRED with `needsRepair` set in mesh:state until a pairing succeeds (key-loss.ts).
        if (e.code === 'key-lost') {
          const host = await import('../headless/host-bridge');
          if (host.hasHost() && await (await import('./key-loss')).repairAfterKeyLoss({ userData: i.userData, acknowledge: async () => { await host.hostCall('acknowledgeKeyLoss'); } })) {
            (await import('./active')).setNeedsRepair(true, i.userData); log('INFO', 'Mesh', 'key-lost-repaired');
            // WHY the word is changed for this process only: the key this process holds is the fresh one the app made after the loss; the next start gets the real word from the app
            i = { ...i, secretStoreBackend: () => 'android_keystore' };
            return runSwitchover2(i);
          }
        }
        log('INFO', 'Mesh', 'refused', { reason: e.code }); setMeshStartFailed(true, e.code === 'key-lost' ? 'key-lost' : namedRefusal(e.code)); return null;
      }
      throw e;
    }
  } catch { /* benign: any other failure is met again, and reported, by the start itself */ }
  return runSwitchover2(i);
}
async function runSwitchover2(i: MeshBootInput): Promise<MeshHandle | null> {
  const { runSwitchover } = await import('./switchover/boot');
  return runSwitchover({ userData: i.userData, packaged: i.packaged }, (dry) => startMeshNow(i, dry === true));
}

/** The one refusal the Devices window names: a Linux computer with no password safe ('unavailable' there means the same). */
const namedRefusal = (code: string): string | undefined => (code === 'no-secret-store' || (code === 'unavailable' && process.platform === 'linux') ? 'no-secret-store' : undefined);

/** The secret store the Mesh keys are sealed with; null when this computer has none that will do (the start is marked failed for a reason outside this version).
 *  WHY its own function: it is the one part of the start that needs nothing already started, so it can leave `startMeshNow` whole. */
async function chooseSealer(i: MeshBootInput, testMode: boolean, event: (e: string, f?: Record<string, string | number | boolean>) => void) {
  const { insecureTestSealer, safeStorageSealer, MeshKeyStoreRefused } = await import('./keystore');
  let sealer;
  try {
    // Test mode may use the insecure plaintext file (the rig's homes are throwaway); everything else needs a real OS
    // secret store and REFUSES otherwise (design 5.1; round-15 P-3 default: refuse, never plaintext).
    if (!(testMode && process.env.YOUCODED_MESH_KEYSTORE !== 'os') && await superHostKeyRule(i)) {
      // WHY here: the OS keeper when it is there and unlocked, else an owner-only key file, and a move between the two when the keeper comes or goes (superhost-sealer.ts)
      const { chooseSuperHostSealer } = await import('./superhost-sealer');
      const chosen = await chooseSuperHostSealer({ userData: i.userData, preferFile: bootServiceApplies(i) && (await readSuperHostSetting(i.userData)), openKeeper: () => safeStorageSealer(i.secretStoreBackend ? { ...hostBound(i.safeStorage), getSelectedStorageBackend: i.secretStoreBackend } : i.safeStorage) });
      sealer = chosen.sealer; event('key-store', { store: chosen.store, moved: chosen.moved ?? 'no' });
    } else
    sealer = testMode && process.env.YOUCODED_MESH_KEYSTORE !== 'os' ? insecureTestSealer({ testMode: true }) : safeStorageSealer(i.secretStoreBackend ? { ...hostBound(i.safeStorage), getSelectedStorageBackend: i.secretStoreBackend } : i.safeStorage);
  } catch (e) {
    if (e instanceof MeshKeyStoreRefused) { event('refused', { reason: e.code }); setMeshStartFailed(true, namedRefusal(e.code)); setMeshStartTrouble('other'); return null; }
    throw e;
  }
  return sealer;
}

/** Shrunk timers for the rig (test mode only; a normal run uses the service's own defaults). */
function rigTimers(testMode: boolean) {
  const ms = (name: string): number | undefined => (testMode && process.env[name] ? Number(process.env[name]) : undefined);
  return { relayBaseDelayMs: ms('YOUCODED_MESH_RELAY_BACKOFF_MS'), removeWaitMs: ms('YOUCODED_MESH_REMOVE_WAIT_MS'), relayRetryMs: ms('YOUCODED_MESH_RELAY_RETRY_MS'), genTakeoverMs: ms('YOUCODED_MESH_GEN_TAKEOVER_MS'), headsEveryMs: ms('YOUCODED_MESH_HEADS_MS') };
}

async function startMeshNow(i: MeshBootInput, dry = false): Promise<MeshHandle | null> {
  const sw = await meshSwitch({ userData: i.userData, packaged: i.packaged });
  if (!sw.on) return null;
  // WHY: a product default that a rig can still turn off. Only test mode honours "0", so a stray variable in a user's shell changes nothing.
  const on = (name: string): boolean => !(sw.testMode && process.env[name] === '0');
  const event = (e: string, f: Record<string, string | number | boolean> = {}): void => log('INFO', 'Mesh', e, f);
  // WHY hoisted: a start that fails part-way (a late import, a screen layer that throws, a control socket that cannot open) must stop what already started, or a half-started service keeps its timers, watchers and chat feed running
  // with nothing owning it. Every piece started below is remembered here so the failure path can stop exactly those.
  let started: import('./service').MeshService | undefined;
  let superControl: { close(): Promise<void> } | null = null;
  let presenceTimer: ReturnType<typeof setTimeout> | null = null;
  let tell: (() => void) | null = null;
  let tellChats: (() => void) | null = null;
  let chatsThrottle: import('./trailing-throttle').TrailingThrottle | null = null;
  let tellPresence: (() => void) | null = null;
  let stopAwake: (() => void) | null = null;
  let stopRecords: (() => void) | null = null;
  let stopProjects: (() => void) | null = null;
  let stopPlugged: (() => void) | null = null;
  let stopNight: (() => void) | null = null;
  let stopStateWatch: (() => void) | null = null;
  const tellState = async (): Promise<void> => {
    const m = await import('./state-push');
    const push = i.push; m.setMeshStatePage(push ? (s) => push(IPC.MESH_STATE_CHANGED, s) : null);
    m.meshStateChanged();
  };
  const teardown = async (): Promise<void> => {
    stopAwake?.(); stopAwake = null; stopRecords?.(); stopRecords = null; stopProjects?.(); stopProjects = null; stopPlugged?.(); stopPlugged = null; stopNight?.(); stopNight = null; stopStateWatch?.(); stopStateWatch = null; setSuperHostRole(false); setMoveProbe(null);
    chatsThrottle?.cancel(); chatsThrottle = null; tell = null; tellChats = null; tellPresence = null; if (presenceTimer) clearTimeout(presenceTimer);
    (await import('./active')).setActiveMeshUi(null);
    // WHY each step on its own (review): a socket that throws on close must not skip stopping the service
    let failure: unknown; let failed = false;
    for (const step of [() => superControl?.close(), () => started?.stop()]) { try { await step(); } catch (cause) { if (!failed) { failed = true; failure = cause; } } }
    if (failed) throw failure;
  };
  /** The one way a Mesh that cannot run goes down, at app start or later. */
  const giveUp = async (failure: unknown): Promise<void> => {
    // A failing mesh must never take the app down with it. Only its shortened, scrubbed reason is kept (start-reason.ts).
    const reason = startReason(failure, os.homedir());
    event('start-failed', { reason });
    // WHY bounded: stopping must never hold up the app's start; whatever started is stopped, then the failure is recorded
    await Promise.race([teardown().catch((cause) => import('../report-failure').then((r) => r.reportFailure({ what: 'stop a Mesh that failed to start', cause, where: 'mesh.start' }))), new Promise<void>((r) => { const t = setTimeout(r, 5000); t.unref?.(); })]);
    // WHY: say so through mesh:state ({ on: true, startFailed: true }) instead of looking exactly like "off"
    setMeshStartFailed(true, undefined, reason);
    setMeshStartTrouble(troubleFrom(failure)); // only the super-host acts on it
    await tellState();
  };
  try {
    // Loaded only now: keeps everything mesh-related out of the process when the mesh is off.
    const { MeshService } = await import('./service');
    const chosenSealer = await chooseSealer(i, sw.testMode, event);
    if (!chosenSealer) return null;
    // WHY changeable: the role can be turned on while the app runs, and the key must then move to where a restart with nobody signed in can read it
    let under = chosenSealer;
    const sealer = { get kind() { return under.kind; }, seal: (b: Buffer) => under.seal(b), open: (b: Buffer) => under.open(b) };
    if (dry) {
      // WHY (review S4): the trial start of the switch-over proves the new sync CAN start (the key store opens, the device list reads) without doing any of its work: nothing reads a chat folder, opens a connection, watches a project or places a file.
      const trial = new MeshService({ userData: i.userData, sealer, testMode: sw.testMode, deviceName: await firstDeviceName(), platform: i.platform ?? process.platform, log: event, relayUrl: undefined, replicator: false });
      started = trial;
      await trial.start();
      return { stop: async () => { await trial.stop(); } };
    }
    // WHY a late-bound hook: the screen layer (below) is made after the service. A device-list change tells the open windows to ask for notices ONLY when the list of things to show changed (devices-ui.ts noticesChanged).
    const { getManagedRoots } = await import('../sync-spaces/service');
    // WHY read before the service is made: `keeper` is an option of the service, fixed for the start. A phone never holds the role, so a saved "on" is ignored there.
    const superHostSaved = ((i.platform ?? process.platform) !== 'android') && (await readSuperHostSetting(i.userData));
    // WHY before the Mesh starts: the chats an older app made here are recorded while no file from another device can be among them (agy/store.ts)
    await new AgyStore(path.dirname(new NativeHome().root)).recordOlderChats();
    const { listSharedFolder, listPickerFolders, folderUsedAt, renameFolder, removeFolder } = await import('../folders-service');
    const { pathKey, readFolders } = await import('../saved-folders');
    const projectsNowChanged = (await import('../sync-spaces/service')).notifyProjectsChanged;
    const svc = new MeshService({
      // a folder that starts syncing is on this device's project list at the same moment, and the screens are told
      listProject: async (folder) => { const undo = await listSharedFolder(folder); if (undo) projectsNowChanged(); return undo && (() => { undo(); projectsNowChanged(); }); },
      listedFolders: () => listPickerFolders().map((f) => f.path),
      unlistProject: (folder) => { if (removeFolder(folder)) projectsNowChanged(); },
      managedProjects: () => getManagedRoots()?.listProjects().map((p) => p.path) ?? [],
      folderUsedAt: (folder) => folderUsedAt(readFolders()).get(pathKey(folder)),
      folderTrust: { says: async (folder) => (await import('../mcp-reconciler')).claudeTrustsFolder(folder), record: async (folder) => (await import('../mcp-reconciler')).trustCopiedProject(folder) },
      projectNickname: { get: (folder) => readFolders().find((f) => pathKey(f.path) === pathKey(folder))?.nickname, set: (folder, name) => { if (renameFolder(folder, name)) projectsNowChanged(); } },
      folderCounts: async (folder) => (await import('../artifacts/projects-index')).countsForPeer(folder),
      onRosterChange: () => { tell?.(); svc.lookAtProjects(); },
      onChatsChange: () => tellChats?.(),
      onPresenceChange: () => tellPresence?.(),
      userData: i.userData, sealer, testMode: sw.testMode, deviceName: await firstDeviceName(), platform: i.platform ?? process.platform, log: event,
      // for "Delete this version": the older sync's backup copies of chats, and the chat search index
      transcriptCopies: async () => (await import('../conversations/service')).getConversationStore()?.root() ?? null,
      searchDir: chatsearchDir(os.homedir()),
      // WHY: only a rig may name another relay; everyone else gets the product constant (empty today: no production relay exists yet, which is a clean state, not an error)
      relayUrl: (sw.testMode ? process.env.YOUCODED_MESH_RELAY_URL : undefined) ?? trialRelayUrl() ?? MESH_RELAY_URL,
      ...rigTimers(sw.testMode),
      // WHY one gate (owner, 2026-12-11): with the Mesh switch on, the chat replicator (and its store), the chat feed, project files and the set of one are ON with no test mode and no per-feature variable.
      // A rig can still switch one OFF by setting its variable to 0 (test mode only; see `on`).
      replicator: on('YOUCODED_MESH_REPLICATOR'),
      chatRoots: on('YOUCODED_MESH_REPLICATOR') && on('YOUCODED_MESH_CHAT_FEED') ? chatRootDirs() : undefined,
      // The same-wifi direct path (direct/index.ts). A shipped build reads nothing from the environment: a list of addresses there is a rig's tool.
      direct: { env: sw.testMode ? process.env : {}, discovery: (await import('./direct')).defaultDiscovery(sw.testMode ? process.env : {}, event), knock: (await import('./direct')).systemKnock(undefined, event) },
      // Project files over the mesh: on with the gate (the service's own fence reads YOUCODED_MESH_FILES, so it is set here unless a rig turned it off).
      files: { env: { ...process.env, YOUCODED_MESH_FILES: on('YOUCODED_MESH_FILES') ? '1' : '0' } },
      // WHY passed straight through: the host's answer decides whether project files can exist here at all (undefined = yes, today's behaviour)
      canRunPrograms: i.canRunPrograms,
      // WHY the power monitor (review N1): a wake from sleep is the one network change the app is told about; the service dials the relay again and moves its same-wifi listener then (and the carrier's own 5 s look catches the rest). Loaded late so the mesh-off path never pulls electron in.
      networkEvents: (cb) => {
        let off = (): void => undefined; let dead = false;
        // WHY the phone's "on screen again" too: a phone has no wake event, and this is the moment its connections must be back
        let shown = true;
        const unshown = hasHost() ? onHostEvent((name, params) => { if (name !== 'foreground') return; const on = !!(params as { on?: boolean } | null)?.on; if (on && !shown) cb(); shown = on; }) : (): void => undefined;
        void import('electron').then(({ powerMonitor }) => { if (dead) return; powerMonitor.on('resume', cb); off = () => { powerMonitor.removeListener('resume', cb); }; })
          .catch((cause) => import('../report-failure').then((r) => r.reportFailure({ what: 'watch for the computer waking so same-wifi can re-listen', cause, where: 'mesh.boot-hook' })));
        return () => { dead = true; unshown(); off(); };
      },
      sleepEvents: (cb) => {
        let off = (): void => undefined; let dead = false;
        void import('electron').then(({ powerMonitor }) => { if (dead) return; powerMonitor.on('suspend', cb); off = () => { powerMonitor.removeListener('suspend', cb); }; })
          .catch((cause) => import('../report-failure').then((r) => r.reportFailure({ what: 'watch for the computer going to sleep so project changes are stored first', cause, where: 'mesh.boot-hook' })));
        return () => { dead = true; off(); };
      },
      // WHY here: the mesh code never asks the system for the home folder itself (home-guard test); a project copy is placed relative to it
      homeFolder: os.homedir(),
      // WHY the system trash: a file another device deleted must be recoverable here (owner decision Q-4); loaded late so the mesh-off path never pulls electron in
      trashItem: async (p: string) => { const { shell } = await import('electron'); await shell.trashItem(p); },
      // every device keeps what another device's change replaces, with the file's other earlier versions
      replacedFile: async (p: string) => (await import('../artifacts/file-versions')).keepReplacedByDevice(p),
      // WHY: the older GitHub-based sync keeps its own hidden history in the same folder name; a folder it manages is never shared here too
      syncSpacesRoots: async () => (await import('../sync-spaces/service')).getManagedRoots()?.spaces().map((x) => x.root) ?? [],
      // WHY: the folder list above counts only while two-way sync is really running (see oldTwoWaySyncActive)
      oldSyncTwoWay: async () => (await import('../sync-spaces/service')).oldTwoWaySyncActive(),
      // WHY: after the switch the projects the screens list as synced are kept in step here (design 2.9)
      syncedProjects: async () => (await import('../sync-spaces/service')).syncedProjectFolders(),
      // Super-host role (design 2.5): explicit, default off. The service itself refuses it without the chat store.
      // A device with the Mesh on and nobody paired yet is its own set of one (the service needs the replicator for it).
      setOfOne: on('YOUCODED_MESH_SET_OF_ONE'),
      // WHY test mode only: an inherited variable must never make an ordinary app a keeper or open a local control socket (the super-host launcher runs in test mode)
      // WHY the saved setting joins the rig's variable (super-host phase 2): a person turns the role on from the Devices screen; it is remembered in <userData>/super-host.json and applies at every start
      keeper: (sw.testMode && process.env[KEEPER_ENV] === '1') || superHostSaved,
      // WHY every device speaks the keeper path in a normal build (phase 2): the role can be switched on at run time on any computer, and every other device must already understand its offers. It does nothing while the set has no super-host.
      keeperPath: sw.testMode ? process.env.YOUCODED_MESH_KEEPER_PATH === '1' : true,
      // WHY not the app's own windowless run (boot-service.ts): that person is asked on the app's screen
      copyBesideExisting: process.env[LAUNCHER_ENV] === '1' && process.env.YOUCODED_SUPERHOST_APP !== '1',
      // WHY the windowless one asks the system: its setup only warns when running-while-signed-out is refused, and that is what brings it back
      restartRefused: async () => {
        if (sw.testMode || (i.platform ?? process.platform) !== 'linux') return false;
        if (process.env[LAUNCHER_ENV] !== '1') return (await import('./boot-service')).restartSettingRefused();
        return (await import('../headless/superhost-linger')).lingerIsOff();
      },
      onSuperHostChange: async (on) => {
        await writeSuperHostSetting(i.userData, on);
        if (bootServiceApplies(i) && !sw.testMode) {
          const bs = await import('./boot-service');
          try {
            if (on && sealer.kind === 'os-secret-store') { under = await (await import('./superhost-sealer')).superHostFileSealer(i.userData); await svc.resealKeys(); event('key-store', { store: 'file', moved: 'to-file' }); }
            if (!(await bs.setBootService(bs.bootServiceInput(i.userData), on))) event('start-after-restart', { problem: 'not-set' });
          } catch (cause) { await import('../report-failure').then((r) => r.reportFailure({ what: 'set the super-host to start after a restart', cause, where: 'mesh.boot-hook' })); }
        }
        setSuperHostRole(on); /* WHY after the file: the follower (tray, login entry, keep-awake) acts on a role that is already remembered */ },
      feedScanMs: sw.testMode && process.env.YOUCODED_MESH_FEED_SCAN_MS ? Number(process.env.YOUCODED_MESH_FEED_SCAN_MS) : undefined,
    });
    started = svc;
    // WHY a promise, acted on only once everything is set up: going live can fail again while the rest of this is still being wired, and the take-down must come after the wiring
    const wentDown = new Promise<unknown>((resolve) => { svc.onLiveFailed = resolve; });
    await svc.start();
    // WHY: "turn on sync", "stop" and a new project on a switched device reach the Mesh through this
    { const sp = await import('../sync-spaces/service'); sp.setDeviceSyncProjects({ turnOn: (f) => svc.shareFolder(f, { chosen: true }), reconcile: () => svc.reconcileSyncedProjects(), failing: () => svc.failingProjects(), waiting: () => svc.waitingProjects(), stillMissing: () => svc.stillMissingProjects(), notSyncing: () => svc.notSyncingProjects(), alone: () => svc.deviceOwner.noOtherDevice(), retry: (f) => svc.retryProject(f), stop: (f, everywhere, tokens) => svc.stopFolder(f, everywhere, tokens), stopped: async (f) => (await svc.stoppedProjectAt(f)) !== null, again: (f) => svc.syncAgain(f), removed: (f) => svc.removedProjectAt(f), stoppedByName: async (n) => liveStops(await svc.settingsOf(projectKey(n))).length > 0, renamed: (f, name) => svc.renameProject(f, name) }); svc.onFailingSaves = () => sp.notifyProjectsChanged(); svc.lookAtProjects(); stopProjects = () => sp.setDeviceSyncProjects(null); }
    // WHY here: the Devices screens (ipc/mesh.ts) reach the running service through this holder; with the switch off this line is never reached, so every call there answers "off".
    const { MeshDevicesUi } = await import('./devices-ui');
    const { setActiveMeshUi } = await import('./active');
    const ui = new MeshDevicesUi(svc, { changed: () => tell?.() });
    setActiveMeshUi(ui);
    const { watchMeshState, meshStateChanged } = await import('./state-push');
    await tellState();
    stopStateWatch = watchMeshState(() => ui.pairingOpen());
    const { pushToWindows } = await import('./active');
    const { meshWatcher } = await import('./watch/app-bridge');
    // WHY here: tags, projects and notes are kept in step between devices by the Mesh now (the old Personal-folder sync is stopped or push-only after the switch-over). The bridge writes what arrives into the app's own files and sends local edits;
    // it also copies what this device already holds into the Mesh once (and again, harmlessly, at every start). See mesh-records-bridge.ts.
    try {
      const { startRecordsBridge } = await import('../mesh-records-bridge');
      const [sp, cv, { IPC: ipcNames }] = await Promise.all([import('../sync-spaces/service'), import('../conversations/service'), import('../../shared/backend-contract')]);
      stopRecords = startRecordsBridge(ui, { prefsDir: svc.dir, settingsArrived: (rows) => {
        pushToWindows(ipcNames.MESH_SETTINGS_ARRIVED, rows);
        if (i.push) i.push(ipcNames.MESH_SETTINGS_ARRIVED, rows); else void import('../mesh-remote-chats').then((m) => m.remoteChats()?.tellViews(ipcNames.MESH_SETTINGS_ARRIVED)).catch(() => undefined /* benign: the screen reads it when next opened */);
      }, personalRoot: () => sp.getManagedRoots()?.personalRoot ?? null, store: () => cv.getConversationStore(), naming: { get: cv.getNamingRecord, mutate: cv.mutateNamingRecord }, shown: (chat, title, how) => meshWatcher()?.renameTabsOf?.(chat, title, how), refreshed: (what, detail) => {
        // WHY per chat for notes and flags: the screens already showing that chat update its one row from the event
        if (detail) void import('../chatsearch-index/outbox-drain').then((o) => o.announceMetaChange(detail.sessionId, detail.title !== undefined ? { title: detail.title } : detail.note !== undefined ? { note: detail.note } : { flag: detail.flag!, value: detail.value! }));
        if (what === 'tags') { pushToWindows(ipcNames.TAGS_CHANGED, {}); cv.emitConversationMetaChanged(); }
        else if (what === 'projects') sp.notifyProjectsChanged(); else cv.emitConversationMetaChanged();
      } }).stop;
    } catch (cause) { void import('../report-failure').then((r) => r.reportFailure({ what: 'keep tags, projects and notes in step with the other devices (they stay as they are on this one)', cause, where: 'mesh.records-bridge' })); }
    // WHY every roster change pokes the windows (it used to poke only when a NEW notice appeared): a device added or removed by THIS device's own screen makes no notice, so the Settings "Devices" row kept saying
    // "This device only" after a pairing until the app was reopened. A roster change is rare, so one poke each is cheap; the windows just ask for the state again.
    // (a computer with windows has no `push`: visiting browsers are poked through the watched tabs they see)
    const pokeAll = (): void => { meshStateChanged(); pushToWindows(IPC.MESH_NOTICES_CHANGED); if (i.push) i.push(); else void import('../mesh-remote-chats').then((m) => m.remoteChats()?.tellViews(IPC.MESH_NOTICES_CHANGED)).catch(() => undefined /* benign: the page asks again when it next shows the chat */); };
    // WHY the copy's progress is pushed with its payload (unlike the pokes above): a progress line has nothing to "ask for" afterwards
    // WHY progress is thinned to about four a second per copy (review S8): the engine reports after every piece, and each report is a message to every window. A change of phase, the end and a failure are never dropped.
    const lastProgress = new Map<string, { at: number; phase: string }>();
    svc.onFetchEvent((e) => {
      if (e.type === 'progress') {
        const prev = lastProgress.get(e.job); const now = Date.now();
        if (prev && prev.phase === e.phase && now - prev.at < 250) return;
        lastProgress.set(e.job, { at: now, phase: e.phase });
      } else lastProgress.delete(e.job);
      // WHY the memory of "is this project here" is dropped when a copy ends: the project is here now, and "(Not Available)" must go from every list without a restart
      if (e.type === 'done') void import('./project-here').then((m) => m.forgetProjectHere(), (cause) => import('../report-failure').then((r) => r.reportFailure({ what: 'forget which projects are missing after a copy', cause, where: 'mesh.boot-hook' })));
      // one or the other: on a phone both routes reach the same page, and a second "done" leaves a finished copy behind
      if (i.push) i.push(IPC.MESH_FETCH_PROJECT_EVENT, e); else pushToWindows(IPC.MESH_FETCH_PROJECT_EVENT, e);
    });
    // WHY (sync problems, owner deck project-copy-3 Q-1): the windows are poked when any project's list of problems changes, and read the list themselves
    svc.onProjectAttention(() => pushToWindows(IPC.MESH_SYNC_PROBLEMS_CHANGED));
    // once now too: a window that asked while the Mesh was starting got an empty list, and what was found meanwhile had nobody to tell
    pushToWindows(IPC.MESH_SYNC_PROBLEMS_CHANGED);
    // WHY at most one poke a second: a move writes several control entries in a row, and each window re-asks the engine when poked.
    // WHY a trailing poke (review T4): a poke inside the first second used to be dropped, so a change that came just after another (a placed file) was never announced
    chatsThrottle = trailingThrottle(pokeAll, 1000);
    tellChats = () => chatsThrottle?.call();
    // WHY one poke 0.4 s after the first change, shared by any change inside that moment: a device that reconnects flips on/off a few times in a row; the windows ask once, for the settled answer.
    tellPresence = () => { if (presenceTimer) return; presenceTimer = setTimeout(() => { presenceTimer = null; pokeAll(); }, 400); presenceTimer.unref?.(); };
    tell = () => { pokeAll(); void ui.noticesChanged().then(() => undefined /* the poke above already told the windows; this only keeps the "last told" list current */).catch((cause) => import('../report-failure').then((r) => r.reportFailure({ what: 'check for devices added or removed by another of your devices (it is checked again at the next change)', cause, where: 'mesh.notices' }))); };
    // The super-host's local control socket (pairing without a screen). WHY here: this is where the live service is, and headless-boot.ts keeps no handle to it.
    const sockPath = process.env[SUPERHOST_SOCKET_ENV];
    if (sockPath && ((sw.testMode && process.env[KEEPER_ENV] === '1') || process.env[LAUNCHER_ENV] === '1')) superControl = await (await import('../headless/superhost-control')).startControlSocket(svc, sockPath, () => { process.kill(process.pid, 'SIGTERM'); /* WHY: headless-main.ts turns SIGTERM into a clean stop; this is only this process's own pid */ });
    // The role as one shared answer (super-host-role.ts) for the window-close rule, the tray, the login entry, the plugged-in keep-awake and the quiet update.
    setSuperHostRole(superHostSaved); setMoveProbe(() => svc.moveInProgress());
    // WHY (owner, 2026-12-19): the windowless super-host updates itself at night (headless/superhost-night-update.ts). Only the launcher's own AppImage copy sets both flags.
    if (process.env[LAUNCHER_ENV] === '1' && process.env.YOUCODED_SUPERHOST_UPDATES === '1') {
      try { stopNight = await (await import('../headless/superhost-night-update')).startNightUpdate(i.userData, (w, f) => event(w, f)); }
      catch (cause) { event('night-update-unavailable', { why: cause instanceof Error ? cause.message : 'unknown' }); }
    }
    // WHY (owner, 2026-12-19): a super-host keeps the computer awake while it is PLUGGED IN, and only then. The windowless Linux box has no Electron, so it asks the kernel and systemd; the app uses its own power monitor and blocker.
    if ((i.platform ?? process.platform) !== 'android') {
      try {
        const aw = await import('./super-host-awake'); const { superHostRoleOn } = await import('./super-host-role');
        if (process.env[LAUNCHER_ENV] === '1') stopPlugged = aw.startPluggedInAwake({ roleOn: superHostRoleOn, onBattery: () => aw.linuxOnBattery(), blocker: aw.inhibitBlocker((w) => event('plugged-in-awake', { problem: w })), log: (w) => event('plugged-in-awake', { problem: w }) }).stop;
        else { const { powerMonitor, powerSaveBlocker } = await import('electron'); stopPlugged = aw.startPluggedInAwake({ roleOn: superHostRoleOn, onBattery: () => powerMonitor.isOnBatteryPower(), blocker: powerSaveBlocker, log: (w) => event('plugged-in-awake', { problem: w }) }).stop; }
      } catch { /* benign: no power information here (a rig, a build without Electron) means no hold, and the computer sleeps as usual */ }
    }
    // WHY here (DECISIONS §2): stay awake while a reply runs on this device. The blocker is the app's one keep-awake door (a computer: the real blocker; the phone: its wake lock through the host bridge). Loaded late so Mesh-off pulls in nothing.
    // WHY 2 hours only on a computer: the phone's wake lock has its own 4 hour ceiling in BackendService.kt.
    // WHY a failed load is skipped: the always-on launcher (superhost-main.ts) runs plain Node with no Electron and no replies of its own to keep awake.
    try { const { startReplyAwake, COMPUTER_MAX_HOLD_MS, PHONE_RENEW_MS } = await import('./awake'); const phone = (i.platform ?? process.platform) === 'android'; const { powerSaveBlocker } = await import('electron');
      stopAwake = startReplyAwake({ anyReplyRunning: () => moveHost()?.anyReplyRunning?.() ?? false, blocker: powerSaveBlocker, now: Date.now, maxHoldMs: phone ? null : COMPUTER_MAX_HOLD_MS, renewAfterMs: phone ? PHONE_RENEW_MS : null, log: (w) => event('awake-failed', { why: w.slice(0, 80) }) }); }
    catch { /* benign: no Electron here (a plain-Node launcher) means nothing to keep awake */ }
    const handle: MeshHandle = { stop: async () => { if (running === handle) { running = null; runningSvc = null; } await teardown(); } };
    running = handle; runningSvc = svc;
    void wentDown.then(async (cause) => { if (runningSvc === svc) { running = null; runningSvc = null; } await giveUp(cause); pokeAll(); });
    return handle;
  } catch (failure) {
    await giveUp(failure);
    return null;
  }
}
