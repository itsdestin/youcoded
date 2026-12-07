// mesh.ts — the Devices screens' channels (design 2.4): the list of devices, adding one, joining, removing, the 30-day offer.
//
// WHY every entry is a thin call to MeshDevicesUi and nothing else: the engine lives in main/mesh/ and is switched OFF for users. With the
// switch off `activeMeshUi()` is null, `mesh:state` answers `{ on: false }` (so the Settings row stays hidden) and every verb answers a named
// "off" failure having done nothing; no mesh code is loaded and nothing is created by these calls.
// WHY remoteAllowed:false: adding or removing a device is decided at the device itself, never from a browser that merely visits this computer
// (design 8: any device may add or remove; the confirm is the tap on THIS device's own screen). The Android app's own screen is the backend's owner, so it still gets the
// real answers. A visiting browser's refused `mesh:state` is read by the shim as "off".
import { IPC } from '../../shared/backend-contract';
import { activeMeshUi, setMeshPushSink } from '../mesh/active';
import { OFF_STATE, type MeshDevicesUi } from '../mesh/devices-ui';
import { defineChannel, type MainChannelDef } from './channel-def';

const OFF: { ok: false; failure: { reason: 'off' } } = { ok: false, failure: { reason: 'off' } };
/** Run `fn` on the service's screen layer, or answer `off` when the Mesh is not running. */
const live = <T, O>(fn: (ui: MeshDevicesUi) => T | Promise<T>, off: O): T | O | Promise<T> => { const ui = activeMeshUi(); return ui ? fn(ui) : off; };

export const meshChannels: MainChannelDef[] = [
  defineChannel({ name: IPC.MESH_STATE, kind: 'handle', remoteAllowed: false, handler: (_p, ctx) => { setMeshPushSink(ctx.desktop?.sendToWindows); return live((ui) => ui.state(), OFF_STATE); } }),
  defineChannel({ name: IPC.MESH_ADD_OPEN, kind: 'handle', remoteAllowed: false, handler: () => live((ui) => ui.addOpen(), OFF) }),
  defineChannel({ name: IPC.MESH_ADD_CLOSE, kind: 'handle', remoteAllowed: false, handler: () => live((ui) => ui.addClose(), OFF) }),
  defineChannel({ name: IPC.MESH_ADD_DECIDE, kind: 'handle', remoteAllowed: false, handler: ({ approve, id, number }) => live((ui) => ui.addDecide(approve === true, typeof id === 'string' && typeof number === 'string' ? { id, number } : undefined), OFF) }),
  defineChannel({ name: IPC.MESH_JOIN, kind: 'handle', remoteAllowed: false, handler: ({ code }) => live((ui) => ui.join(String(code ?? '')), OFF) }),
  defineChannel({ name: IPC.MESH_JOIN_DECIDE, kind: 'handle', remoteAllowed: false, handler: ({ approve, number }) => live((ui) => ui.joinDecide(approve === true, typeof number === 'string' ? number : undefined), OFF) }),
  defineChannel({ name: IPC.MESH_JOIN_CANCEL, kind: 'handle', remoteAllowed: false, handler: () => live((ui) => ui.joinCancel(), OFF) }),
  defineChannel({ name: IPC.MESH_REMOVE_PREVIEW, kind: 'handle', remoteAllowed: false, handler: ({ device }) => live((ui) => ui.removePreview(String(device ?? '')), OFF) }),
  defineChannel({ name: IPC.MESH_REMOVE, kind: 'handle', remoteAllowed: false, handler: ({ devices }) => live((ui) => ui.remove(Array.isArray(devices) ? devices.map(String) : []), { ...OFF, removed: [], pending: [], notRemoved: [] }) }),
  defineChannel({ name: IPC.MESH_STALE_ANSWER, kind: 'handle', remoteAllowed: false, handler: ({ device, remove }) => live((ui) => ui.staleAnswer(String(device ?? ''), remove === true), OFF) }),
  // "Laptop was added by Phone" / "removed by": ask what is new, and say what was shown. The push that tells a window to ask (IPC.MESH_NOTICES_CHANGED) has no entry here, like every main -> window event.
  defineChannel({ name: IPC.MESH_NOTICES, kind: 'handle', remoteAllowed: false, handler: () => live((ui) => ui.notices(), []) }),
  defineChannel({ name: IPC.MESH_NOTICES_ACK, kind: 'handle', remoteAllowed: false, handler: ({ keys }) => live((ui) => ui.ackNotices(keys), OFF) }),
  // The Resume list's chats from every paired device (owner decks "Chats"). `remoteAllowed:false` like the rest: a visiting browser is refused, and the Android app's own page is the backend's owner.
  defineChannel({ name: IPC.MESH_CHATS, kind: 'handle', remoteAllowed: false, handler: async () => (await live((ui) => ui.chatFacts(), null)) ?? [] }),
  defineChannel({ name: IPC.MESH_OPEN_CHAT, kind: 'handle', remoteAllowed: false, handler: ({ chatId }, ctx) => live((ui) => ui.openChat(String(chatId ?? ''), ctx.sender?.id), { ok: false as const, reason: 'off' }) }),
  defineChannel({ name: IPC.MESH_CONTINUE_HERE, kind: 'handle', remoteAllowed: false, handler: ({ chatId }) => live((ui) => ui.continueHere(String(chatId ?? '')), { ok: false as const, reason: 'off' as const }) }),
];
