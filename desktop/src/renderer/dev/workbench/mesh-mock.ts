// window.claude.mesh for the workbench: the Devices screens against made-up devices, one state per `?mesh=<variant>` switch.
//
// WHY here and not in product code: the real answers come from the Mesh engine (main/mesh/devices-ui.ts) and exist only when the Mesh
// switch is on. The workbench has no engine, so it hands the screens the same `MeshState` shape with invented names and numbers, which
// is what lets every screen be photographed and tested in every state. Nothing here is ever loaded by the real app.
import { meshChatsContinue, meshChatsFacts, meshChatsVariant } from './mesh-chats';
import { applyWatchState } from '../../state/watch-state';
import { noteNotSent } from '../../state/watch-not-sent';
import type { MeshAck, MeshBridge, MeshMoveFacts, MeshContinueResult, MeshDeviceRow, MeshHosting, MeshJoining, MeshNotice, MeshRemovePreview, MeshState } from '../../../shared/mesh-devices-types';

const NOW = Date.now();
const H = 3_600_000;
const D = 24 * H;
const dev = (id: string, name: string, platform: string, o: Partial<MeshDeviceRow> = {}): MeshDeviceRow => ({ id, name, platform, isThis: false, online: false, lastSeenMs: null, addedBy: null, pending: false, alwaysOn: false, ...o });
const DESKTOP = dev('desktop', 'Desktop', 'win32', { isThis: true });
const PHONE = dev('phone', 'Phone', 'android', { online: true, addedBy: 'Desktop' });
const LAPTOP = dev('laptop', 'Laptop', 'darwin', { lastSeenMs: NOW - 2 * D, addedBy: 'Phone' });
const HOME = dev('home', 'Home server', 'linux', { online: true, alwaysOn: true, addedBy: 'Desktop' });
const TABLET = dev('tablet', 'Tablet', 'android', { lastSeenMs: NOW - 34 * D, addedBy: 'Phone' });

// A chat that runs on another device (watching deck / chats-3 O-2): this device is the Desktop (`?mesh=watch`) or the Phone (`?mesh=watch-phone`); the chat's state comes from `?watch=`.
const PHONE_HERE = dev('phone', 'Phone', 'android', { isThis: true });
const DESKTOP_THERE = dev('desktop', 'Desktop', 'win32', { online: true, addedBy: 'Phone' });

const CODE = 'K7M2-X9QD-4TPA-W6RB-3HN'; // 19 letters and digits in groups of four, as the engine shows it
const base = (devices: MeshDeviceRow[], more: Partial<MeshState> = {}): MeshState => ({ on: true, inSet: true, relay: 'ready', devices, hosting: null, joining: null, stale: null, ...more });
const hosting = (stage: MeshHosting['stage'], more: Partial<MeshHosting> = {}): MeshHosting => ({ stage, code: CODE, expiresAtMs: NOW + 4 * 60_000, ...more });
const combine = { together: [{ name: 'Desktop' }, { name: 'Laptop' }, { name: 'Home server' }], theirs: { chats: 630, projects: 9 }, mine: { chats: 212, projects: 4 } };
const joining = (j: MeshJoining): Partial<MeshState> => ({ joining: j, inSet: true });

/** The state each `?mesh=` value shows. Unknown or missing = the Mesh is off (what a real user sees). */
function meshVariant(v: string | null): MeshState {
  switch (v) {
    case 'list': case 'chats': case 'chats-flow': return base([DESKTOP, PHONE, LAPTOP, HOME]);
    case 'chats-solo': return base([DESKTOP]);
    case 'several': return base([DESKTOP, PHONE, LAPTOP, HOME, TABLET]);
    case 'one': return base([DESKTOP]);
    case 'unpaired': return base([], { inSet: false });
    case 'add-waiting': return base([DESKTOP, PHONE, LAPTOP, HOME], { hosting: hosting('waiting') });
    case 'asking': return base([DESKTOP, PHONE, LAPTOP, HOME], { hosting: hosting('asking', { who: { name: 'Phone', platform: 'android' }, number: '47 29' }) });
    case 'asking-combine': return base([DESKTOP, LAPTOP, HOME], { hosting: hosting('asking', { who: { name: 'Phone', platform: 'android' }, number: '47 29', combine: { ...combine, together: [{ name: 'Phone' }, { name: 'Laptop' }, { name: 'Home server' }] } }) });
    case 'host-added': return base([DESKTOP, PHONE, LAPTOP, HOME], { hosting: hosting('added', { who: { name: 'Phone', platform: 'android' } }) });
    case 'join-connecting': return base([], { inSet: false, ...joining({ stage: 'connecting' }) });
    case 'join-number': return base([], { inSet: false, ...joining({ stage: 'number', number: '47 29' }) });
    case 'join-combine': return base([DESKTOP], joining({ stage: 'combine', number: '47 29', combine: { together: [{ name: 'Desktop' }, { name: 'Laptop' }, { name: 'Home server' }], theirs: { chats: 630, projects: 9 }, mine: { chats: 212, projects: 4 } } }));
    case 'join-wrong': return base([], { inSet: false, ...joining({ stage: 'failed', failure: { reason: 'wrong-code' } }) });
    case 'join-closed': return base([], { inSet: false, ...joining({ stage: 'failed', failure: { reason: 'code-closed' } }) });
    case 'join-error': return base([], { inSet: false, ...joining({ stage: 'failed', failure: { reason: 'error' } }) });
    case 'stale': return base([DESKTOP, PHONE, HOME, TABLET], { stale: { id: 'tablet', name: 'Tablet', platform: 'android', days: 34 } });
    // the notice variants show the plain list; their notices come from `noticesFor`
    case 'notice-added': case 'notice-removed': case 'notice-together': return base([DESKTOP, PHONE, LAPTOP, HOME]);
    // WHY not in a set (the sample showed NO notice): the app closes "removed from your devices" by itself as soon as this device is in a set again (DeviceNotices.tsx), so a sample that says "in a set" erased its own notice.
    case 'notice-removed-here': return base([DESKTOP], { inSet: false });
    case 'watch': return base([DESKTOP, PHONE, LAPTOP]);
    case 'watch-phone': return base([PHONE_HERE, DESKTOP_THERE, LAPTOP]);
    default: return { on: false };
  }
}

/** What the engine would say is new, for the `?mesh=notice-*` variants (the app shows each in its floating notice, then acknowledges it). */
function noticesFor(v: string | null): MeshNotice[] {
  switch (v) {
    case 'notice-added': return [{ keys: ['laptop'], kind: 'added', names: ['Laptop'], by: 'Phone' }];
    case 'notice-removed': return [{ keys: ['removed:tablet'], kind: 'removed', names: ['Tablet'], by: 'Phone' }];
    case 'notice-together': return [{ keys: ['laptop', 'home'], kind: 'added', names: ['Laptop', 'Home server'], by: 'Phone' }];
    case 'notice-removed-here': return [{ keys: ['removed:desktop'], kind: 'removed-here', names: ['Desktop'], by: 'Phone' }];
    default: return [];
  }
}

const ok: MeshAck = { ok: true };

/** Who added whom, by device id (the engine reads it from the signed roster by id, so two devices with one name still behave). */
const ADDER: Record<string, string> = { phone: 'desktop', home: 'desktop', laptop: 'phone', tablet: 'phone' };

/** `?mesh=flow` plays the engine's side for the saved click paths; `flow-partial` fails the second removal; `flow-pending` answers "saved, not yet confirmed"; a removal is accepted only for what its preview listed (as the engine does). */
export function createMeshMock(variant: string | null): MeshBridge {
  // WHY (Destin: the phone pictures read "This computer"): the app says "This phone" only when it runs as the Android app, so the phone samples run as it (`?phone=1`, and every `watch-phone`).
  // Set before anything draws; the phone samples are separate page loads, so it never leaks into a computer sample.
  // WHY guarded: the mock is also built by node tests that have no page (no `location`); with no page there are no switches
  const search = typeof location === 'undefined' ? '' : location.search;
  if (variant === 'watch-phone' || new URLSearchParams(search).get('phone') === '1') (window as { __PLATFORM__?: string }).__PLATFORM__ = 'android';
  const watchParam = variant === 'watch' || variant === 'watch-phone' ? new URLSearchParams(search).get('watch') : null;
  if (watchParam) seedWatch(variant === 'watch-phone', watchParam);
  const flow = !!variant && variant.startsWith('flow');
  let s = meshVariant(flow ? 'list' : variant);
  if (flow) s = { ...s, devices: [DESKTOP, PHONE, LAPTOP, HOME] };
  const set = (m: Partial<MeshState>): void => { s = { ...s, ...m }; };
  const all = (): MeshDeviceRow[] => s.devices ?? [];
  const previews = new Map<string, Set<string>>();
  let pending = noticesFor(variant);
  return {
    state: async () => s,
    addOpen: async () => {
      if (flow) {
        set({ hosting: hosting('waiting') });
        setTimeout(() => { if (s.hosting?.stage === 'waiting') set({ hosting: hosting('asking', { who: { name: 'Tablet', platform: 'android' }, number: '47 29', id: 'q1' }) }); }, 600);
      }
      return ok;
    },
    addClose: async () => { if (flow) set({ hosting: null }); return ok; },
    addDecide: async (approve) => {
      if (!flow) return ok;
      set(approve ? { hosting: { ...hosting('added', { who: { name: 'Tablet', platform: 'android' } }), code: '' }, devices: [...all(), dev('tablet', 'Tablet', 'android', { online: true, addedBy: 'Desktop' })] } : { hosting: { ...hosting('declined'), code: '' } });
      return ok;
    },
    join: async () => ok, joinDecide: async () => ok, joinCancel: async () => ok,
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
      if (variant === 'flow-partial' && devices.length > 1) {
        set({ devices: all().filter((x) => x.id !== devices[0]) });
        return { ok: false, failure: { reason: 'error' }, removed: [devices[0]], pending: [], notRemoved: devices.slice(1) };
      }
      set({ devices: all().filter((x) => !devices.includes(x.id)) });
      return variant === 'flow-pending' ? { ok: true, removed: [], pending: devices } : { ok: true, removed: devices, pending: [] };
    },
    staleAnswer: async () => ok,
    // `?watch=busy` never answers (the standard busy strip stays up); `?watch=failed` answers with a named reason (the standard error box).
    continueHere: async (req) => {
      if (watchParam === 'busy') return new Promise<MeshContinueResult>(() => undefined);
      // `?project=missing`: the chat's project is not on this device, so a plain "Continue here" is refused as project-missing (the popup shows), and the popup's own button (talkOnly) starts the chat here
      if (new URLSearchParams(location.search).get('project') === 'missing') return req.talkOnly ? { ok: true, sessionId: 'wb-continued', started: true } : { ok: false, failure: { reason: 'project-missing' } };
      if (watchParam === 'failed') return { ok: false, failure: { reason: 'chat-unreachable' } };
      // from the Resume popup (names the chat): that chat's own id; from the chat view's strip (names a version): the practice chat, resumed here under a practice folder
      if (req.chatId) return meshChatsContinue(meshChatsVariant() ?? '', req.chatId);
      return { ok: true, sessionId: 'wb-continued', resume: { projectSlug: 'wb-project', projectPath: '/home/workbench/project', provider: 'claude', model: null } };
    },
    // "Run it there" (watching deck 2): `?move=` picks what the practice facts say, `?watch=failed|busy` what the move does. The reply / commands lines come from the practice chat's own state, not from here.
    moveFacts: async (req) => {
      const m = new URLSearchParams(location.search).get('move');
      const to = all().find((d) => d.id === req.to);
      if (m === 'busy-facts') return new Promise(() => undefined);
      const facts: MeshMoveFacts = { chatId: 'claude-code:wb-1', targetName: to?.name ?? 'Phone', chatIsHere: watchParam === 'local', projectNotShared: m === 'notshared' || m === 'both', targetRefuses: m === 'refuses' ? 'project-missing' : m === 'model' || m === 'model-native' ? 'model-missing' : null, replyRunning: false, runtime: m === 'model-native' ? 'native' : 'claude-code' };
      return { ok: true, facts };
    },
    moveChat: async () => {
      const m = new URLSearchParams(location.search).get('move');
      if (m === 'busy') return new Promise(() => undefined);
      // the practice device's reply never ends: every try is told "not yet", so the waiting popup stays as drawn
      if (m === 'pending') return { ok: false, failure: { reason: 'reply-running' } };
      if (m === 'failed') return { ok: false, failure: { reason: 'no-answer' } };
      return { ok: true, chatId: 'claude-code:wb-1' };
    },
    notices: async () => pending,
    ackNotices: async (keys) => { pending = pending.filter((n) => !n.keys.every((k) => keys.includes(k))); return ok; },
    onNoticesChanged: () => () => {},
    // The Resume list's chats (mesh-chats.ts): the practice facts; opening a chat that is on shows nothing more here (the browser just closes); Continue here answers the chat's own id.
    chats: async () => { const v = meshChatsVariant(); return v ? meshChatsFacts(v) : []; },
    openChat: async () => ({ ok: true, sessionId: 'wb-watched' }),
  };
}

/** The practice chat (`wb-1`) as a chat another device runs. `local` = a chat this device runs itself (the chip names this device, no strip). */
function seedWatch(phoneHere: boolean, scene: string): void {
  if (scene === 'local') return;
  const there = phoneHere ? 'desktop' : 'phone';
  // `closed` is only the case that still exists: the device that ran the chat went away without the person closing the chat (a chat they CLOSE leaves every device and never reaches this strip), so it offers Continue here.
  // WHY busy no longer sits on the off Laptop (Destin: a loading bar beside a chip reading "Laptop (offline)" does not fit): the chat is on a device that is on and has stopped serving it, which is what offers Continue here and then waits.
  // `failed` keeps the off Laptop on purpose: the sentence names the same device the chip does.
  const hostDevice = scene === 'offline' || scene === 'failed' ? 'laptop' : there;
  const state = scene === 'live' ? 'live' : scene === 'update' ? 'update-needed' : scene === 'closed' || scene === 'busy' ? 'not-hosted' : scene === 'connecting' ? 'connecting' : 'host-offline';
  applyWatchState({ sessionId: 'wb-1', hostDevice, version: 'aa', state });
  if (scene === 'notsent') noteNotSent('wb-1', 'host-offline');
}
