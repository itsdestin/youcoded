// The one place the running Mesh service is kept so the app's screens (through the channel table, ipc/mesh.ts) can reach it.
//
// WHY a module-level holder: boot-hook.ts starts the service (only when the switch is on) and main.ts keeps no handle to it. With the
// switch off nothing is ever set here, so every Devices call finds `null` and answers "off" without touching anything.
import type { MeshDevicesUi } from './devices-ui';

let current: MeshDevicesUi | null = null;
export const setActiveMeshUi = (ui: MeshDevicesUi | null): void => { current = ui; };
export const activeMeshUi = (): MeshDevicesUi | null => current;
