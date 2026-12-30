// The one place the running Mesh service is kept so the app's screens (through the channel table, ipc/mesh.ts) can reach it.
//
// WHY a module-level holder: boot-hook.ts starts the service (only when the switch is on) and main.ts keeps no handle to it. With the
// switch off nothing is ever set here, so every Devices call finds `null` and answers "off" without touching anything.
import type { MeshDevicesUi } from './devices-ui';
import type { MeshState } from '../../shared/mesh-devices-types';
import { chatsOwnId } from '../session-opens';
import { IPC } from '../../shared/backend-contract';
import { backupRunning, backupStatus } from '../sync-spaces/backup-lane';

let current: MeshDevicesUi | null = null;
export const setActiveMeshUi = (ui: MeshDevicesUi | null): void => { current = ui; };
export const activeMeshUi = (): MeshDevicesUi | null => current;
/** A conversation id as its chat knows itself: what everything kept per chat is kept under (session-opens.ts `chatsOwnId`). */
export const ownConversation = (conversation: string): string => chatsOwnId(conversation, (kind, id) => current?.chatKeyFor?.(kind, id) ?? `${kind}:${id}`);

// WHY (mesh move rebuild, step 2): right after app launch the Mesh is still loading its log. A resume waits for it a short while, then starts anyway (a damaged Mesh must never lock anyone out);
// the start is looked at again when the loading ends, and ended if another device has the chat.
let starting: Promise<unknown> = Promise.resolve();
export const noteMeshStarting = (p: Promise<unknown>): void => { starting = p.catch(() => undefined /* benign: the start's own caller reports the failure */); noted(); };
// WHY: the app starts the Mesh after its windows. Before this, `meshSettled` answers at once and a start would skip the gate.
let noted: () => void = () => {};
const boot = new Promise<void>((resolve) => { noted = resolve; });
export const meshBootNoted = (): Promise<void> => boot;
/** Resolves when the Mesh has finished starting (or failed to), or after `limitMs`. At once when it never started. */
export const meshSettled = (limitMs?: number): Promise<void> => new Promise((resolve) => {
  const t = limitMs === undefined ? undefined : setTimeout(resolve, limitMs);
  void starting.then(() => { clearTimeout(t); resolve(); });
});
/** Put back a view tab at launch. WHY the wait: the launch only knows the Mesh has STARTED loading, and unlike a chat start nothing on this path waits for it to finish. */
export async function restoreViewWhenLoaded(chat: string, tab: string, place: number, instance?: string): Promise<{ ok: boolean; reason?: string }> {
  await meshSettled();
  return (await current?.restoreView(chat, tab, place, instance)) ?? { ok: false, reason: 'not-available' };
}
// Loading reads only this device's disk: one that takes this long has failed as far as a waiting person is concerned.
export const MESH_LOAD_LIMIT_MS = 10_000;
/** What a chat start waits for. Past the limit it goes on as offline and `mesh:state` says the Mesh could not start,
 *  until the load ends after all. A Mesh that is off has settled by the time anything asks. */
export const meshLoaded = async (): Promise<void> => {
  let done = false;
  const settled = starting.then(() => { done = true; setSlow(false); });
  await meshSettled(MESH_LOAD_LIMIT_MS);
  if (!done) setSlow(true);
  void settled;
};
let slow = false;
// `mesh:state` answers differently while slow, so the screens are told. WHY imported late: state-push imports this file.
function setSlow(v: boolean): void {
  if (slow === v) return;
  slow = v;
  void import('./state-push').then((m) => m.meshStateChanged()).catch(() => undefined /* benign: a screen reads the state when it next asks */);
}
/** The load ran past its limit and has not ended. */
export const meshStillLoading = (): boolean => slow;

// WHY: the switch is on but the engine failed to start. `mesh:state` then says so (`startFailed`) instead of the same plain "off" as a switched-off Mesh; the screens decide how to show it.
let startFailed = false;
let startFailedReason: string | null = null;
let startFailedDetail: string | null = null;
// WHY (super-host review F2): the windowless super-host must end itself when its Mesh cannot start, and needs to know whether that is this build's fault
let startTrouble: 'version' | 'other' | null = null;
export const setMeshStartTrouble = (t: 'version' | 'other' | null): void => { startTrouble = t; };
export const meshStartTrouble = (): 'version' | 'other' | null => startTrouble;
// WHY an optional reason: a refusal with a known cause (crypto-unavailable) says so in mesh:state; a plain failure keeps today's answer
export const setMeshStartFailed = (v: boolean, reason?: string, detail?: string): void => { startFailed = v; startFailedReason = v ? reason ?? null : null; startFailedDetail = v ? detail ?? null : null; };
/** What `mesh:state` answers while no engine is running. */
let switchBlocked: NonNullable<MeshState['switchBlocked']> | null = null;
export const setSwitchBlocked = (v: NonNullable<MeshState['switchBlocked']> | null): void => { switchBlocked = v; };
// WHY remembered here: the phone lost its Mesh key and must be paired again (key-loss.ts). `mesh:state` says so (`needsRepair`) until a pairing succeeds; the marker file keeps it across restarts.
let needsRepair = false; let repairDir: string | null = null;
export const setNeedsRepair = (v: boolean, userData?: string): void => { needsRepair = v; if (userData) repairDir = userData; };
/** Called once the device is in a set again: the marker is removed and the flag drops. */
export function clearNeedsRepairIfPaired(): void { if (!needsRepair) return; needsRepair = false; if (repairDir) void import('./key-loss').then((m) => m.clearNeedsRepair(repairDir as string)).catch(() => { needsRepair = true; /* benign: the marker stayed, so it is still true and the next state read tries again */ }); }
export const needsRepairNow = (): boolean => needsRepair;
export const meshOffState = (): MeshState => ({ ...(startFailed || slow ? { on: true, startFailed: true, ...(startFailedReason ? { startFailedReason } : {}), ...(startFailedDetail ? { startFailedDetail } : {}) } : switchBlocked ? { on: true, switchBlocked } : { on: false }), ...(needsRepair ? { needsRepair: true } : {}) });
/** The GitHub backup's last upload and failures for `mesh:state` (undefined = no GitHub backup on this device, so nothing is added to the answer). */
export function backupForState(): MeshState['backup'] {
  if (!backupRunning()) return undefined;
  const b = backupStatus();
  return { lastOkMs: b.lastOkMs, failures: b.failures.map((f) => ({ spaceId: f.spaceId, code: f.code })) };
}

// WHY the push sink is learned from the first Devices call and not handed in at boot: the holder of "tell every window of this computer" is the channel table's
// desktop door (ipc/mesh.ts reads it from its call), and main.ts / headless-boot.ts are at their line budgets. Until a window has asked once there is nothing to push to,
// and a window that opens later asks for the notices itself, so nothing is lost. A phone's backend has no windows: boot-hook's `push` option (headless-boot.ts) pokes its page instead.
let sink: ((channel: string, payload: unknown) => void) | null = null;
export const setMeshPushSink = (fn: ((channel: string, payload: unknown) => void) | undefined): void => { if (fn) sink = fn; };
export const pushToWindows = (channel: string, payload: unknown = null): void => { sink?.(channel, payload); };

/** A resumed chat's folder is settled after the windows have already read the tab list, so they are told to look again (the open chat's sync notice names the project by this folder). */
export function settleSessionFolder(info: { cwd: string }, cwd: string): void {
  if (info.cwd === cwd) return;
  info.cwd = cwd;
  pushToWindows(IPC.MESH_SYNC_PROBLEMS_CHANGED);
}
