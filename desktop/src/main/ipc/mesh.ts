// mesh.ts — the Devices screens' channels (design 2.4): the list of devices, adding one, joining, removing, the unlock, the 30-day offer.
//
// WHY every entry is a thin call to MeshDevicesUi and nothing else: the engine lives in main/mesh/ and is switched OFF for users. With the
// switch off `activeMeshUi()` is null, `mesh:state` answers `{ on: false }` (so the Settings row stays hidden) and every verb answers a named
// "off" failure having done nothing; no mesh code is loaded and nothing is created by these calls.
// WHY remoteAllowed:false: adding or removing a device is decided at the device itself, never from a browser that merely visits this computer
// (design 8: any device may add or remove, after ITS OWN unlock). The Android app's own screen is the backend's owner, so it still gets the
// real answers. A visiting browser's refused `mesh:state` is read by the shim as "off".
import { IPC } from '../../shared/backend-contract';
import { activeMeshUi } from '../mesh/active';
import { OFF_STATE, type MeshDevicesUi } from '../mesh/devices-ui';
import { defineChannel, type MainChannelDef } from './channel-def';

const OFF: { ok: false; failure: { reason: 'off' } } = { ok: false, failure: { reason: 'off' } };
/** Run `fn` on the service's screen layer, or answer `off` when the Mesh is not running. */
const live = <T, O>(fn: (ui: MeshDevicesUi) => T | Promise<T>, off: O): T | O | Promise<T> => { const ui = activeMeshUi(); return ui ? fn(ui) : off; };

export const meshChannels: MainChannelDef[] = [
  defineChannel({ name: IPC.MESH_STATE, kind: 'handle', remoteAllowed: false, handler: () => live((ui) => ui.state(), OFF_STATE) }),
  defineChannel({ name: IPC.MESH_ADD_OPEN, kind: 'handle', remoteAllowed: false, handler: () => live((ui) => ui.addOpen(), OFF) }),
  defineChannel({ name: IPC.MESH_ADD_CLOSE, kind: 'handle', remoteAllowed: false, handler: () => live((ui) => ui.addClose(), OFF) }),
  defineChannel({ name: IPC.MESH_ADD_DECIDE, kind: 'handle', remoteAllowed: false, handler: ({ approve }) => live((ui) => ui.addDecide(approve === true), OFF) }),
  defineChannel({ name: IPC.MESH_JOIN, kind: 'handle', remoteAllowed: false, handler: ({ code }) => live((ui) => ui.join(String(code ?? '')), OFF) }),
  defineChannel({ name: IPC.MESH_JOIN_DECIDE, kind: 'handle', remoteAllowed: false, handler: ({ approve }) => live((ui) => ui.joinDecide(approve === true), OFF) }),
  defineChannel({ name: IPC.MESH_JOIN_CANCEL, kind: 'handle', remoteAllowed: false, handler: () => live((ui) => ui.joinCancel(), OFF) }),
  defineChannel({ name: IPC.MESH_UNLOCK, kind: 'handle', remoteAllowed: false, handler: (payload) => {
    const { intent, inApp } = (payload ?? {}) as { intent?: unknown; inApp?: unknown };
    // WHY the intent is checked here and nothing else is read from the screen: the screen can only say WHAT it wants confirmed. It cannot say "confirmed".
    const i = intent as { kind?: unknown; devices?: unknown; number?: unknown; code?: unknown } | undefined;
    if ((i?.kind === 'add' || i?.kind === 'combine') && typeof i.number === 'string') return live((ui) => ui.unlock({ kind: i.kind as 'add' | 'combine', number: i.number as string }, inApp === true), OFF);
    if (i?.kind === 'join' && typeof i.code === 'string') return live((ui) => ui.unlock({ kind: 'join', code: i.code as string }, inApp === true), OFF);
    if (i?.kind === 'remove' && Array.isArray(i.devices)) return live((ui) => ui.unlock({ kind: 'remove', devices: (i.devices as unknown[]).map(String) }, inApp === true), OFF);
    return OFF;
  } }),
  defineChannel({ name: IPC.MESH_REMOVE_PREVIEW, kind: 'handle', remoteAllowed: false, handler: ({ device }) => live((ui) => ui.removePreview(String(device ?? '')), OFF) }),
  defineChannel({ name: IPC.MESH_REMOVE, kind: 'handle', remoteAllowed: false, handler: ({ devices }) => live((ui) => ui.remove(Array.isArray(devices) ? devices.map(String) : []), { ...OFF, removed: [], pending: [], notRemoved: [] }) }),
  defineChannel({ name: IPC.MESH_STALE_ANSWER, kind: 'handle', remoteAllowed: false, handler: ({ device, remove }) => live((ui) => ui.staleAnswer(String(device ?? ''), remove === true), OFF) }),
];
