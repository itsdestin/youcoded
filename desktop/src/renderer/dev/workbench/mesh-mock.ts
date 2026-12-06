// window.claude.mesh for the workbench: the Devices screens against made-up devices, one state per `?mesh=<variant>` switch.
//
// WHY here and not in product code: the real answers come from the Mesh engine (main/mesh/devices-ui.ts) and exist only when the Mesh
// switch is on. The workbench has no engine, so it hands the screens the same `MeshState` shape with invented names and numbers, which
// is what lets every screen be photographed and tested in every state. Nothing here is ever loaded by the real app.
import type { MeshAck, MeshBridge, MeshDeviceRow, MeshHosting, MeshJoining, MeshRemovePreview, MeshState, MeshUnlockIntent } from '../../../shared/mesh-devices-types';

const NOW = Date.now();
const H = 3_600_000;
const D = 24 * H;
const dev = (id: string, name: string, platform: string, o: Partial<MeshDeviceRow> = {}): MeshDeviceRow => ({ id, name, platform, isThis: false, online: false, lastSeenMs: null, addedBy: null, pending: false, alwaysOn: false, ...o });
const DESKTOP = dev('desktop', 'Desktop', 'win32', { isThis: true });
const PHONE = dev('phone', 'Phone', 'android', { online: true, addedBy: 'Desktop' });
const LAPTOP = dev('laptop', 'Laptop', 'darwin', { lastSeenMs: NOW - 2 * D, addedBy: 'Phone' });
const HOME = dev('home', 'Home server', 'linux', { online: true, alwaysOn: true, addedBy: 'Desktop' });
const TABLET = dev('tablet', 'Tablet', 'android', { lastSeenMs: NOW - 34 * D, addedBy: 'Phone' });

const CODE = 'K7M2-X9QD-4TPA-W6RB-3HN'; // 19 letters and digits in groups of four, as the engine shows it
const base = (devices: MeshDeviceRow[], more: Partial<MeshState> = {}): MeshState => ({ on: true, inSet: true, relay: 'ready', devices, hosting: null, joining: null, unlock: { method: 'in-app', fresh: false }, stale: null, ...more });
const hosting = (stage: MeshHosting['stage'], more: Partial<MeshHosting> = {}): MeshHosting => ({ stage, code: CODE, expiresAtMs: NOW + 4 * 60_000, ...more });
const combine = { together: [{ name: 'Desktop' }, { name: 'Laptop' }, { name: 'Home server' }], theirs: { chats: 630, projects: 9 }, mine: { chats: 212, projects: 4 } };
const joining = (j: MeshJoining): Partial<MeshState> => ({ joining: j, inSet: true });

/** The state each `?mesh=` value shows. Unknown or missing = the Mesh is off (what a real user sees). */
function meshVariant(v: string | null): MeshState {
  switch (v) {
    case 'list': return base([DESKTOP, PHONE, LAPTOP, HOME]);
    case 'several': return base([DESKTOP, PHONE, LAPTOP, HOME, TABLET]);
    case 'one': return base([DESKTOP]);
    case 'unpaired': return base([], { inSet: false });
    case 'add-waiting': return base([DESKTOP, PHONE, LAPTOP, HOME], { hosting: hosting('waiting') });
    case 'add-expired': return base([DESKTOP, PHONE, LAPTOP, HOME], { hosting: hosting('closed', { expiresAtMs: NOW - 60_000 }) });
    case 'asking': return base([DESKTOP, PHONE, LAPTOP, HOME], { hosting: hosting('asking', { who: { name: 'Phone', platform: 'android' }, number: '47 29' }) });
    case 'asking-combine': return base([DESKTOP, LAPTOP, HOME], { hosting: hosting('asking', { who: { name: 'Phone', platform: 'android' }, number: '47 29', combine: { ...combine, together: [{ name: 'Phone' }, { name: 'Laptop' }, { name: 'Home server' }] } }) });
    case 'asking-fresh': return base([DESKTOP, PHONE, LAPTOP, HOME], { unlock: { method: 'in-app', fresh: true }, hosting: hosting('asking', { who: { name: 'Phone', platform: 'android' }, number: '47 29' }) });
    case 'host-added': return base([DESKTOP, PHONE, LAPTOP, HOME], { hosting: hosting('added', { who: { name: 'Phone', platform: 'android' } }) });
    case 'join-connecting': return base([], { inSet: false, ...joining({ stage: 'connecting' }) });
    case 'join-number': return base([], { inSet: false, ...joining({ stage: 'number', number: '47 29' }) });
    case 'join-combine': return base([DESKTOP], joining({ stage: 'combine', number: '47 29', combine: { together: [{ name: 'Desktop' }, { name: 'Laptop' }, { name: 'Home server' }], theirs: { chats: 630, projects: 9 }, mine: { chats: 212, projects: 4 } } }));
    case 'join-wrong': return base([], { inSet: false, ...joining({ stage: 'failed', failure: { reason: 'wrong-code' } }) });
    case 'join-closed': return base([], { inSet: false, ...joining({ stage: 'failed', failure: { reason: 'code-closed' } }) });
    case 'join-error': return base([], { inSet: false, ...joining({ stage: 'failed', failure: { reason: 'error' } }) });
    case 'stale': return base([DESKTOP, PHONE, HOME, TABLET], { stale: { id: 'tablet', name: 'Tablet', platform: 'android', days: 34 } });
    default: return { on: false };
  }
}

const ok: MeshAck = { ok: true };

/** Who added whom, by device id (the engine reads it from the signed roster by id, so two devices with one name still behave). */
const ADDER: Record<string, string> = { phone: 'desktop', home: 'desktop', laptop: 'phone', tablet: 'phone' };

/** `?mesh=flow` plays the engine's side for the saved click paths; `flow-partial` fails the second removal; `flow-pending` answers "saved, not yet confirmed"; `flow-locked` refuses an add or removal until the unlock was pressed (as the engine does, and it needs pressing again after each one). */
export function createMeshMock(variant: string | null): MeshBridge {
  const flow = !!variant && variant.startsWith('flow');
  let s = meshVariant(flow ? 'list' : variant);
  if (flow) s = { ...s, devices: [DESKTOP, PHONE, LAPTOP, HOME] };
  // WHY a key, not a flag: the real engine's confirmation is per action and tied to what the person was shown (the question's number, the exact list), spent by the one action it was for.
  let slip: string | null = null;
  const set = (m: Partial<MeshState>): void => { s = { ...s, ...m, unlock: { method: 'in-app', fresh: slip !== null } }; };
  const keyOf = (i: MeshUnlockIntent): string => (i.kind === 'remove' ? `remove:${[...new Set(i.devices)].sort().join(',')}` : i.kind === 'join' ? `join:${i.code.replace(/[^A-Za-z0-9]/g, '').toUpperCase()}` : `${i.kind}:${i.number}`);
  const all = (): MeshDeviceRow[] => s.devices ?? [];
  const previews = new Map<string, Set<string>>();
  const needUnlock = (key: string): boolean => { const ok = slip === key; slip = null; set({}); return ok; };
  return {
    state: async () => s,
    addOpen: async () => {
      if (flow) {
        set({ hosting: hosting('waiting') });
        setTimeout(() => { if (s.hosting?.stage === 'waiting') set({ hosting: hosting('asking', { who: { name: 'Tablet', platform: 'android' }, number: '47 29' }) }); }, 600);
      }
      return ok;
    },
    addClose: async () => { if (flow) set({ hosting: null }); return ok; },
    addDecide: async (approve) => {
      if (!flow) return ok;
      if (approve && !needUnlock('add:47 29')) return { ok: false, failure: { reason: 'needs-unlock' } };
      set(approve ? { hosting: { ...hosting('added', { who: { name: 'Tablet', platform: 'android' } }), code: '' }, devices: [...all(), dev('tablet', 'Tablet', 'android', { online: true, addedBy: 'Desktop' })] } : { hosting: { ...hosting('declined'), code: '' } });
      return ok;
    },
    join: async () => ok, joinDecide: async () => ok, joinCancel: async () => ok,
    // WHY the first ask answers "confirm in the app": the workbench plays a computer with no device lock of its own (the engine's `confirm-in-app` answer), so the app's own Confirm screen shows
    // and its button is what opens the one action.
    unlock: async (intent, inApp) => {
      if (!flow) return ok;
      if (!inApp) return { ok: false, failure: { reason: 'confirm-in-app' } };
      slip = keyOf(intent); set({}); return ok;
    },
    removePreview: async (device) => {
      const d = all().find((x) => x.id === device);
      if (!d || d.isThis) return { ok: false, failure: { reason: 'not-an-active-device' } };
      const added = all().filter((x) => ADDER[x.id] === d.id);
      previews.set(d.id, new Set(added.map((x) => x.id)));
      const preview: MeshRemovePreview = { device: d, added };
      return { ok: true, preview };
    },
    remove: async (devices) => {
      const none = { removed: [] as string[], pending: [] as string[], notRemoved: devices };
      if (!flow) return { ok: true, removed: devices, pending: [] };
      const allowed = previews.get(devices[0]);
      previews.delete(devices[0]);
      if (!allowed || new Set(devices).size !== devices.length || devices.slice(1).some((d) => !allowed.has(d))) return { ok: false, failure: { reason: 'not-in-preview' }, ...none };
      if (!needUnlock(keyOf({ kind: 'remove', devices }))) return { ok: false, failure: { reason: 'needs-unlock' }, ...none };
      if (variant === 'flow-partial' && devices.length > 1) {
        set({ devices: all().filter((x) => x.id !== devices[0]) });
        return { ok: false, failure: { reason: 'error' }, removed: [devices[0]], pending: [], notRemoved: devices.slice(1) };
      }
      set({ devices: all().filter((x) => !devices.includes(x.id)) });
      return variant === 'flow-pending' ? { ok: true, removed: [], pending: devices } : { ok: true, removed: devices, pending: [] };
    },
    staleAnswer: async () => ok,
  };
}
