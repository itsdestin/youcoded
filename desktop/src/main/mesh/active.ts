// The one place the running Mesh service is kept so the app's screens (through the channel table, ipc/mesh.ts) can reach it.
//
// WHY a module-level holder: boot-hook.ts starts the service (only when the switch is on) and main.ts keeps no handle to it. With the
// switch off nothing is ever set here, so every Devices call finds `null` and answers "off" without touching anything.
import type { MeshDevicesUi } from './devices-ui';
import type { MeshState } from '../../shared/mesh-devices-types';

let current: MeshDevicesUi | null = null;
export const setActiveMeshUi = (ui: MeshDevicesUi | null): void => { current = ui; };
export const activeMeshUi = (): MeshDevicesUi | null => current;

// WHY: the switch is on but the engine failed to start. `mesh:state` then says so (`startFailed`) instead of the same plain "off" as a switched-off Mesh; the screens decide how to show it.
let startFailed = false;
export const setMeshStartFailed = (v: boolean): void => { startFailed = v; };
/** What `mesh:state` answers while no engine is running. */
let switchBlocked: NonNullable<MeshState['switchBlocked']> | null = null;
export const setSwitchBlocked = (v: NonNullable<MeshState['switchBlocked']> | null): void => { switchBlocked = v; };
export const meshOffState = (): MeshState => (startFailed ? { on: true, startFailed: true } : switchBlocked ? { on: true, switchBlocked } : { on: false });

// WHY the push sink is learned from the first Devices call and not handed in at boot: the holder of "tell every window of this computer" is the channel table's
// desktop door (ipc/mesh.ts reads it from its call), and main.ts / headless-boot.ts are at their line budgets. Until a window has asked once there is nothing to push to,
// and a window that opens later asks for the notices itself, so nothing is lost. A phone's backend has no windows: boot-hook's `push` option (headless-boot.ts) pokes its page instead.
let sink: ((channel: string, payload: unknown) => void) | null = null;
export const setMeshPushSink = (fn: ((channel: string, payload: unknown) => void) | undefined): void => { if (fn) sink = fn; };
export const pushToWindows = (channel: string, payload: unknown = null): void => { sink?.(channel, payload); };
