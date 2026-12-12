// The ONE entry the app's boot paths call (main.ts and headless-boot.ts): `startMeshIfEnabled(...)`.
//
// WHY A SEPARATE FILE: main.ts, headless-boot.ts and remote-shim.ts have line budgets (tests/line-budgets.test.ts), so the
// wiring lives here and each boot path adds a single guarded call. This file imports only config.ts (a tiny file that
// reads one optional file) until the switch says yes; the service, crypto and socket code load lazily after that.
//
// When the switch is OFF this returns null having done nothing but read `<userData>/mesh-switch.json` (and found nothing):
// no folder, no file, no socket, no timer.
import os from 'os';
import path from 'path';
import { meshSwitch } from './config';
import type { SafeStorageLike } from './keystore';
import { log } from '../logger';
import { IPC } from '../../shared/backend-contract';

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
}
/** Methods are called on the original object (a plain spread would lose `this`). */
const hostBound = (s: SafeStorageLike): SafeStorageLike => ({ isEncryptionAvailable: () => s.isEncryptionAvailable(), encryptString: (v) => s.encryptString(v), decryptString: (v) => s.decryptString(v) });
export interface MeshHandle { stop(): Promise<void> }
/** The super-host launcher (headless/superhost-main.ts) sets these two; nobody else does. Both stay behind the Mesh switch and, today, behind test mode (no chat store otherwise). */
const KEEPER_ENV = 'YOUCODED_MESH_KEEPER';
const SUPERHOST_SOCKET_ENV = 'YOUCODED_SUPERHOST_SOCKET';

export async function startMeshIfEnabled(i: MeshBootInput): Promise<MeshHandle | null> {
  const sw = await meshSwitch({ userData: i.userData, packaged: i.packaged });
  if (!sw.on) return null;
  const event = (e: string, f: Record<string, string | number | boolean> = {}): void => log('INFO', 'Mesh', e, f);
  try {
    // Loaded only now: keeps everything mesh-related out of the process when the mesh is off.
    const { insecureTestSealer, safeStorageSealer, MeshKeyStoreRefused } = await import('./keystore');
    const { MeshService } = await import('./service');
    let sealer;
    try {
      // Test mode may use the insecure plaintext file (the rig's homes are throwaway); everything else needs a real OS
      // secret store and REFUSES otherwise (design 5.1; round-15 P-3 default: refuse, never plaintext).
      sealer = sw.testMode && process.env.YOUCODED_MESH_KEYSTORE !== 'os' ? insecureTestSealer({ testMode: true }) : safeStorageSealer(i.secretStoreBackend ? { ...hostBound(i.safeStorage), getSelectedStorageBackend: i.secretStoreBackend } : i.safeStorage);
    } catch (e) {
      if (e instanceof MeshKeyStoreRefused) { event('refused', { reason: e.code }); return null; }
      throw e;
    }
    // WHY a late-bound hook: the screen layer (below) is made after the service. A device-list change tells the open windows to ask for notices ONLY when the list of things to show changed (devices-ui.ts noticesChanged).
    let tell: (() => void) | null = null;
    let tellChats: (() => void) | null = null;
    let tellPresence: (() => void) | null = null;
    const svc = new MeshService({
      onRosterChange: () => tell?.(),
      onChatsChange: () => tellChats?.(),
      onPresenceChange: () => tellPresence?.(),
      userData: i.userData, sealer, testMode: sw.testMode, deviceName: process.env.YOUCODED_DEVICE_NAME || os.hostname(), platform: i.platform ?? process.platform, log: event,
      relayUrl: sw.testMode ? process.env.YOUCODED_MESH_RELAY_URL : undefined,
      relayBaseDelayMs: sw.testMode && process.env.YOUCODED_MESH_RELAY_BACKOFF_MS ? Number(process.env.YOUCODED_MESH_RELAY_BACKOFF_MS) : undefined,
      // Shrunk timers for the rig (test mode only; a normal run uses the service's own defaults).
      pairConfirmMs: sw.testMode && process.env.YOUCODED_MESH_PAIR_CONFIRM_MS ? Number(process.env.YOUCODED_MESH_PAIR_CONFIRM_MS) : undefined,
      removeWaitMs: sw.testMode && process.env.YOUCODED_MESH_REMOVE_WAIT_MS ? Number(process.env.YOUCODED_MESH_REMOVE_WAIT_MS) : undefined,
      relayRetryMs: sw.testMode && process.env.YOUCODED_MESH_RELAY_RETRY_MS ? Number(process.env.YOUCODED_MESH_RELAY_RETRY_MS) : undefined,
      genTakeoverMs: sw.testMode && process.env.YOUCODED_MESH_GEN_TAKEOVER_MS ? Number(process.env.YOUCODED_MESH_GEN_TAKEOVER_MS) : undefined,
      headsEveryMs: sw.testMode && process.env.YOUCODED_MESH_HEADS_MS ? Number(process.env.YOUCODED_MESH_HEADS_MS) : undefined,
      // The chat replicator (and so the chat store folder) exists only in test mode AND behind its own variable: no adapter feeds it yet, so a real run must never create its folders.
      replicator: sw.testMode && process.env.YOUCODED_MESH_REPLICATOR === '1',
      // The real chat files flow into the store only in test mode, with the replicator on AND its own variable. WHY the same fence as the replicator: the product path (a relay address
      // outside test mode) does not exist yet, so nothing may start reading a user's chats because of this; the product switch-on is a one-line change here when that exists.
      // The folders are the ones the app writes: Claude Code's `projects` and YouCoded's own `sessions` (design 3.1), under THIS process's home (a dev or rig instance has its own).
      chatRoots: sw.testMode && process.env.YOUCODED_MESH_REPLICATOR === '1' && process.env.YOUCODED_MESH_CHAT_FEED === '1'
        ? [{ runtime: 'claude-code' as const, dir: path.join(os.homedir(), '.claude', 'projects') }, { runtime: 'native' as const, dir: path.join(os.homedir(), '.youcoded', 'sessions') }] : undefined,
      // The same-wifi direct path: test mode only, and still needs YOUCODED_MESH_DIRECT=1 (direct/index.ts fence).
      direct: sw.testMode ? { env: process.env } : undefined,
      // Project files over the mesh: test mode only, and still needs YOUCODED_MESH_FILES=1 (service.ts fence).
      files: sw.testMode ? { env: process.env } : undefined,
      // WHY here: the mesh code never asks the system for the home folder itself (home-guard test); a project copy is placed relative to it
      homeFolder: os.homedir(),
      // WHY the system trash: a file another device deleted must be recoverable here (owner decision Q-4); loaded late so the mesh-off path never pulls electron in
      trashItem: async (p: string) => { const { shell } = await import('electron'); await shell.trashItem(p); },
      // WHY: the older GitHub-based sync keeps its own hidden history in the same folder name; a folder it manages is never shared here too
      syncSpacesRoots: async () => (await import('../sync-spaces/service')).getManagedRoots()?.spaces().map((x) => x.root) ?? [],
      // Super-host role (design 2.5): explicit, default off. The service itself refuses it without the chat store.
      // A device with the Mesh on and nobody paired yet is its own set of one (test mode with the replicator only; the service re-checks both).
      setOfOne: sw.testMode && process.env.YOUCODED_MESH_SET_OF_ONE === '1',
      keeper: process.env[KEEPER_ENV] === '1',
      keeperPath: process.env.YOUCODED_MESH_KEEPER_PATH === '1', // an ordinary device that should speak the super-host path (a keeper always does)
      feedScanMs: sw.testMode && process.env.YOUCODED_MESH_FEED_SCAN_MS ? Number(process.env.YOUCODED_MESH_FEED_SCAN_MS) : undefined,
    });
    await svc.start();
    // WHY here: the Devices screens (ipc/mesh.ts) reach the running service through this holder; with the switch off this line is never reached, so every call there answers "off".
    const { MeshDevicesUi } = await import('./devices-ui');
    const { setActiveMeshUi } = await import('./active');
    const ui = new MeshDevicesUi(svc);
    setActiveMeshUi(ui);
    const { pushToWindows } = await import('./active');
    // WHY every roster change pokes the windows (it used to poke only when a NEW notice appeared): a device added or removed by THIS device's own screen makes no notice, so the Settings "Devices" row kept saying
    // "This device only" after a pairing until the app was reopened. A roster change is rare, so one poke each is cheap; the windows just ask for the state again.
    const pokeAll = (): void => { pushToWindows(IPC.MESH_NOTICES_CHANGED); i.push?.(); };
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
      pushToWindows(IPC.MESH_FETCH_PROJECT_EVENT, e); i.push?.(IPC.MESH_FETCH_PROJECT_EVENT, e);
    });
    // WHY duck-typed (sync problems, owner deck project-copy-3 Q-1): the engine's `onProjectAttention(cb)` is built beside this; until it exists nothing is pushed and the windows read the list when they open and on the other pokes
    (svc as unknown as { onProjectAttention?: (cb: () => void) => unknown }).onProjectAttention?.(() => pushToWindows(IPC.MESH_SYNC_PROBLEMS_CHANGED));
    // WHY at most one poke a second: a move writes several control entries in a row, and each window re-asks the engine when poked.
    let lastChatsPoke = 0;
    tellChats = () => { const t = Date.now(); if (t - lastChatsPoke < 1000) return; lastChatsPoke = t; pokeAll(); };
    // WHY one poke 0.4 s after the first change, shared by any change inside that moment: a device that reconnects flips on/off a few times in a row; the windows ask once, for the settled answer.
    let presenceTimer: ReturnType<typeof setTimeout> | null = null;
    tellPresence = () => { if (presenceTimer) return; presenceTimer = setTimeout(() => { presenceTimer = null; pokeAll(); }, 400); presenceTimer.unref?.(); };
    tell = () => { pokeAll(); void ui.noticesChanged().then(() => undefined /* the poke above already told the windows; this only keeps the "last told" list current */).catch((cause) => import('../report-failure').then((r) => r.reportFailure({ what: 'check for devices added or removed by another of your devices (it is checked again at the next change)', cause, where: 'mesh.notices' }))); };
    let control: { close(): Promise<void> } | null = null;
    const token = process.env.YOUCODED_MESH_TEST_TOKEN;
    // WHY removed from the environment once read (review 15): every terminal the backend starts inherits its environment, so the
    // control token would otherwise sit in front of any program the assistant runs. Test mode only; a no-op otherwise.
    delete process.env.YOUCODED_MESH_TEST_TOKEN;
    if (sw.testMode && token && token.length >= 32) control = await (await import('./test-control')).startTestControl(svc, token);
    // The super-host's local control socket (pairing without a screen). WHY here: this is where the live service is, and headless-boot.ts keeps no handle to it.
    const sockPath = process.env[SUPERHOST_SOCKET_ENV];
    let superControl: { close(): Promise<void> } | null = null;
    if (sockPath && process.env[KEEPER_ENV] === '1') superControl = await (await import('../headless/superhost-control')).startControlSocket(svc, sockPath);
    return { stop: async () => { tell = null; tellChats = null; tellPresence = null; if (presenceTimer) clearTimeout(presenceTimer); (await import('./active')).setActiveMeshUi(null); await control?.close(); await superControl?.close(); await svc.stop(); } };
  } catch {
    // A failing mesh must never take the app down with it; nothing from the error is logged (it could echo bytes).
    event('start-failed');
    return null;
  }
}
