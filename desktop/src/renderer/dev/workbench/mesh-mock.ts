// window.claude.mesh for the workbench: the Devices screens against made-up devices, one state per `?mesh=<variant>` switch.
//
// WHY here and not in product code: the real answers come from the Mesh engine (main/mesh/devices-ui.ts) and exist only when the Mesh
// switch is on. The workbench has no engine, so it hands the screens the same `MeshState` shape with invented names and numbers, which
// is what lets every screen be photographed and tested in every state. Nothing here is ever loaded by the real app.
import { setChatStuck } from '../../state/chat-stuck';
import { meshChatsContinue, meshChatsFacts, meshChatsVariant, neverAnswers } from './mesh-chats';
import { applyWatchState } from '../../state/watch-state';
import { noteNotSent } from '../../state/watch-not-sent';
import { RUN_BOLD, type ScreenRun, type WatchScreen } from '../../../shared/watch-screen';
import type { MeshProjectFile, MeshFetchEvent, MeshFetchFacts, MeshFetchFailure, MeshAck, MeshBridge, MeshMoveFacts, MeshContinueResult, MeshDeviceRow, MeshHosting, MeshJoining, MeshNotice, MeshRemovePreview, MeshState } from '../../../shared/mesh-devices-types';

const NOW = Date.now();
const H = 3_600_000;
const D = 24 * H;
const dev = (id: string, name: string, platform: string, o: Partial<MeshDeviceRow> = {}): MeshDeviceRow => ({ id, name, platform, isThis: false, online: false, lastSeenMs: null, addedBy: null, pending: false, alwaysOn: false, ...o });
const DESKTOP = dev('desktop', 'Desktop', 'win32', { isThis: true });
const PHONE = dev('phone', 'Phone', 'android', { online: true, addedBy: 'Desktop', path: 'direct' });
const LAPTOP = dev('laptop', 'Laptop', 'darwin', { lastSeenMs: NOW - 2 * D, addedBy: 'Phone' });
const HOME = dev('home', 'Home server', 'linux', { online: true, alwaysOn: true, addedBy: 'Desktop', path: 'relay' });
const TABLET = dev('tablet', 'Tablet', 'android', { lastSeenMs: NOW - 34 * D, addedBy: 'Phone' });

/** A picture of the other device's terminal, 110 columns wide (wider than a phone). */
function watchedScreen(): WatchScreen {
  const line = (text: string, fg: number | null = null, flags = 0): ScreenRun[] => [[text, fg, null, flags]];
  const rule = '─'.repeat(108);
  return { cols: 110, lines: [
    line('> Tidy up the photo import and check that the tests still pass'), [],
    [['● ', 2, null, 0], ['I will look at the import code first, then run its tests.', null, null, 0]], [],
    [['● ', 2, null, 0], ['Read', null, null, RUN_BOLD], ['(src/import/photos.ts)', null, null, 0]], line('  ⎿  Read 214 lines', 8), [],
    [['● ', 2, null, 0], ['Bash', null, null, RUN_BOLD], ['(npm test -- photos)', null, null, 0]],
    line('  ⎿  PASS  tests/photos.test.ts', 2), line('       12 passed, 0 failed', 8), [],
    line('✻ Checking the folder names… (esc to interrupt · 41s · 2.3k tokens)', 3), [],
    line(`╭${rule}╮`, 8), [['│ > ', 8, null, 0], [' '.repeat(105), null, null, 0], ['│', 8, null, 0]], line(`╰${rule}╯`, 8),
    line('  ⏵⏵ accept edits on (shift+tab to cycle)', 5),
  ] };
}

// A chat that runs on another device (watching deck / chats-3 O-2): this device is the Desktop (`?mesh=watch`) or the Phone (`?mesh=watch-phone`); the chat's state comes from `?watch=`.
const PHONE_HERE = dev('phone', 'Phone', 'android', { isThis: true });
const DESKTOP_THERE = dev('desktop', 'Desktop', 'win32', { online: true, addedBy: 'Phone' });

// Super-host screens (`?mesh=sh-*`, super-host phase 1): the Home computer is the other device. `?phone=1` makes THIS device the phone instead (its cog offers Rename only).
// WHY a separate set of names: the approved pictures call the holder "Home computer"; nothing here is ever loaded by the real app.
const phoneParam = (): boolean => typeof location !== 'undefined' && new URLSearchParams(location.search).get('phone') === '1';
const MIN = 60_000;
function superHostVariant(v: string): MeshState | null {
  const phone = phoneParam();
  const me = phone ? dev('phone', 'Phone', 'android', { isThis: true, canBeSuperHost: false }) : dev('desktop', 'Desktop', 'win32', { isThis: true, canBeSuperHost: true });
  const homeBase = dev('home', 'Home computer', 'win32', { online: true, addedBy: me.name, path: 'relay', canBeSuperHost: true });
  const home = (o: Partial<MeshDeviceRow>): MeshDeviceRow => ({ ...homeBase, ...o });
  const holderDown = (ms: number) => base([me, home({ superHost: true, online: false, unreachableMs: ms, path: 'offline' })]);
  switch (v) {
    case 'sh-one': return base([me]);
    case 'sh-none': return base([me, homeBase]);
    case 'sh-on': return base([me, home({ superHost: true })]);
    case 'sh-catching': return base([me, home({ superHost: true })], { superHostCatchingUp: true });
    case 'sh-quiet': return holderDown(30 * MIN);
    case 'sh-down': return holderDown(61 * MIN);
    case 'sh-here': return base([{ ...me, superHost: true }, homeBase]);
    // a long name and every part at once, to see the card hold on a 390px phone
    case 'sh-long': return base([me, home({ name: 'The very long name of the computer that sits in the hall cupboard at home', superHost: true, online: false, unreachableMs: 61 * MIN, path: 'offline' })]);
    default: return null;
  }
}

const CODE = 'K7M2-X9QD-4TPA-W6RB-3HN'; // 19 letters and digits in groups of four, as the engine shows it
const base = (devices: MeshDeviceRow[], more: Partial<MeshState> = {}): MeshState => ({ on: true, inSet: true, relay: 'ready', cloudCaching: true, keepOldChats: false, keepOldChatsBytes: 2_400_000_000, devices, hosting: null, joining: null, stale: null, ...more });
const hosting = (stage: MeshHosting['stage'], more: Partial<MeshHosting> = {}): MeshHosting => ({ stage, code: CODE, expiresAtMs: NOW + 4 * 60_000, ...more });
// everyone who ends up together when the practice Phone joins
const NETWORK = ['Desktop', 'Home server', 'Laptop', 'Phone'];
const combine = { together: [{ name: 'Desktop' }, { name: 'Laptop' }, { name: 'Home server' }], theirs: { chats: 630, projects: 9 }, mine: { chats: 212, projects: 4 } };
const joining = (j: MeshJoining): Partial<MeshState> => ({ joining: j, inSet: true });

/** The state each `?mesh=` value shows. Unknown or missing = the Mesh is off (what a real user sees). */
function meshVariant(v: string | null): MeshState {
  const sh = v ? superHostVariant(v) : null;
  if (sh) return sh;
  switch (v) {
    // design-2 S-4: the same-wifi switch is shown (available), on or off
    case 'direct': return base([DESKTOP, PHONE, LAPTOP, HOME], { direct: { enabled: true, available: true } });
    case 'direct-off': return base([DESKTOP, PHONE, LAPTOP, HOME], { direct: { enabled: false, available: true } });
    case 'list': case 'chats': case 'chats-flow': case 'chats-project': case 'chats-unsettled': case 'chats-removed': return base([DESKTOP, PHONE, LAPTOP, HOME]);
    case 'chats-solo': return base([DESKTOP]);
    // switched on but the engine could not start: `mesh:state` says so and nothing else is filled in
    case 'start-failed': return { on: true, startFailed: true };
    case 'start-failed-nosafe': return { on: true, startFailed: true, startFailedReason: 'no-secret-store' };
    case 'several': return base([DESKTOP, PHONE, LAPTOP, HOME, TABLET]);
    case 'one': return base([DESKTOP]);
    case 'unpaired': return base([], { inSet: false });
    case 'add-waiting': return base([DESKTOP, PHONE, LAPTOP, HOME], { hosting: hosting('waiting') });
    case 'asking': return base([DESKTOP, PHONE, LAPTOP, HOME], { hosting: hosting('asking', { who: { name: 'Phone', platform: 'android' }, number: '472918', network: NETWORK }) });
    case 'asking-combine': return base([DESKTOP, LAPTOP, HOME], { hosting: hosting('asking', { who: { name: 'Phone', platform: 'android' }, number: '472918', network: NETWORK, combine: { ...combine, together: [{ name: 'Phone' }, { name: 'Laptop' }, { name: 'Home server' }] } }) });
    case 'host-waiting': return base([DESKTOP, LAPTOP, HOME], { hosting: hosting('waiting-agree', { who: { name: 'Phone', platform: 'android' }, number: '472918', network: NETWORK }) });
    case 'host-added': return base([DESKTOP, PHONE, LAPTOP, HOME], { hosting: hosting('added', { who: { name: 'Phone', platform: 'android' } }) });
    case 'join-connecting': return base([], { inSet: false, ...joining({ stage: 'connecting' }) });
    case 'join-number': return base([], { inSet: false, ...joining({ stage: 'number', number: '472918', hostName: 'Laptop', network: NETWORK }) });
    case 'join-adding': return base([], { inSet: false, ...joining({ stage: 'adding', number: '472918', hostName: 'Laptop', network: NETWORK }) });
    case 'join-combine-one': return base([DESKTOP], joining({ stage: 'combine', number: '472918', hostName: 'Laptop', network: NETWORK, combine: { together: [{ name: 'Desktop' }, { name: 'Laptop' }], theirs: { chats: 630, projects: 9 }, mine: { chats: 0, projects: 0 } } }));
    case 'join-confirm': return base([], { inSet: false, ...joining({ stage: 'confirm', number: '472918', hostName: 'Laptop', network: NETWORK }) });
    // the engine as it is today: the joining device is not told the other one's name
    case 'join-unnamed': return base([], { inSet: false, ...joining({ stage: 'confirm', number: '472918', network: NETWORK }) });
    case 'join-combine': return base([DESKTOP], joining({ stage: 'combine', number: '472918', hostName: 'Laptop', network: NETWORK, combine: { together: [{ name: 'Desktop' }, { name: 'Laptop' }, { name: 'Home server' }], theirs: { chats: 630, projects: 9 }, mine: { chats: 212, projects: 4 } } }));
    case 'join-wrong': return base([], { inSet: false, ...joining({ stage: 'failed', failure: { reason: 'wrong-code' } }) });
    case 'join-closed': return base([], { inSet: false, ...joining({ stage: 'failed', failure: { reason: 'code-closed' } }) });
    case 'join-error': return base([], { inSet: false, ...joining({ stage: 'failed', failure: { reason: 'error' } }) });
    case 'stale': return base([DESKTOP, PHONE, HOME, TABLET], { stale: { id: 'tablet', name: 'Tablet', platform: 'android', days: 34 } });
    // the notice variants show the plain list; their notices come from `noticesFor`
    case 'notice-added': case 'notice-removed': case 'notice-together': return base([DESKTOP, PHONE, LAPTOP, HOME]);
    // WHY not in a set (the sample showed NO notice): the app closes "removed from your devices" by itself as soon as this device is in a set again (DeviceNotices.tsx), so a sample that says "in a set" erased its own notice.
    case 'notice-removed-here': return base([DESKTOP], { inSet: false });
    // Backup & sync's GitHub backup status (walkthrough-1 Q-2): uploaded 2 hours ago, 3 days ago (amber), failed, and failed because the GitHub sign-in expired
    case 'backup-ok': return base([DESKTOP, PHONE], { backup: { lastOkMs: NOW - 2 * 3_600_000, failures: [] } });
    case 'backup-amber': return base([DESKTOP, PHONE], { backup: { lastOkMs: NOW - 3 * D, failures: [] } });
    case 'backup-failed': return base([DESKTOP, PHONE], { backup: { lastOkMs: NOW - 5 * 3_600_000, failures: [{ spaceId: 'personal', code: 'error' }] } });
    case 'backup-auth': return base([DESKTOP, PHONE], { backup: { lastOkMs: NOW - 5 * 3_600_000, failures: [{ spaceId: 'personal', code: 'github-auth' }] } });
    // design-2 S-6: the Laptop's clock is 5 minutes behind this one's (negative seconds), and 2 hours ahead
    // design-2 S-2: this phone lost its key
    // a lost key takes the other devices' names with it: only this one is left to draw
    case 'repair': return base([DESKTOP], { needsRepair: true, inSet: false });
    case 'away': return base([DESKTOP, PHONE, LAPTOP], { pairAgain: 'away' });
    case 'notice-followed': return base([DESKTOP, PHONE, LAPTOP, HOME]);
    case 'clock': case 'notice-clock': return base([DESKTOP, PHONE, LAPTOP, HOME], { clockSkew: { peer: 'laptop', peerName: 'Laptop', seconds: -300 } });
    case 'clock-ahead': return base([DESKTOP, PHONE, LAPTOP, HOME], { clockSkew: { peer: 'laptop', peerName: 'Laptop', seconds: 7200 } });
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
    case 'notice-followed': return [{ keys: ['followed:set'], kind: 'followed', names: phoneParam() ? ['Desktop', 'Home computer', 'Laptop'] : ['Home computer', 'Laptop', 'Phone'], by: 'Phone' }];
    case 'notice-removed-here': return [{ keys: ['removed:desktop'], kind: 'removed-here', names: ['Desktop'], by: 'Phone' }];
    default: return [];
  }
}

const ok: MeshAck = { ok: true };

/** Who added whom, by device id (the engine reads it from the signed roster by id, so two devices with one name still behave). */
const ADDER: Record<string, string> = { phone: 'desktop', home: 'desktop', laptop: 'phone', tablet: 'phone' };

// Project copy (owner decks mesh-sync-project-copy and -2): `?copy=` scripts the engine's side. Offer: `ok` (default), `off` (the other device is off), `nospace` (the facts say it does not fit), `same` (a folder is already there).
// Strip, shown at once as the engine's latest state of the chat `claude-code:wb-copy` (the practice chat wb-1 is given that chat id): `copying`, `waiting`, `done`, `done-late`, `stopped`, `nospace-failed`, `held`, `failed`.
// `run` = started by the confirmation, then plays progress, a wait, and done. Nothing here is ever loaded by the real app.
const COPY_CHAT = 'claude-code:wb-copy';
const copyParam = (): string | null => (typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('copy'));
const COPY_FACTS: MeshFetchFacts = { chat: 'claude-code:wb-copy', holder: 'desktop', holderName: 'Desktop', project: 'p1', name: 'Budget planner', destination: '/home/workbench/Budget planner', files: 412, bytes: 1_181_116_006, historyBytes: 0,
  stays: [{ path: '.env', why: 'never-sync' }, { path: 'node_modules', why: 'generated' }, { path: 'raw-video.mov', why: 'over-cap' }], staysTotal: 3, staysCut: false, needBytes: 2_576_980_378, freeBytes: 48_000_000_000, enough: true, approx: false };
const GB = 1024 ** 3;
function copyEvent(state: string): MeshFetchEvent | null {
  const progress = (phase: 'preparing' | 'downloading' | 'checking' | 'placing' | 'waiting', done: number, total = 2.4 * GB): MeshFetchEvent => ({ type: 'progress', job: 'wb-job', chat: COPY_CHAT, phase, bytesDone: done, bytesTotal: total, holderName: 'Desktop' });
  // the engine's phases (U3): preparing has no total yet; checking and placing come after the last byte
  if (state === 'preparing') return progress('preparing', 0, 0);
  if (state === 'checking') return progress('checking', 2.4 * GB);
  if (state === 'placing') return progress('placing', 2.4 * GB);
  if (state === 'copying') return progress('downloading', 1.1 * GB);
  if (state === 'waiting') return progress('waiting', 1.1 * GB);
  if (state === 'done' || state === 'done-late') return { type: 'done', job: 'wb-job', chat: COPY_CHAT, folder: '/home/workbench/Budget planner', syncing: true, held: [] };
  if (state === 'stopped') return { type: 'failed', job: 'wb-job', chat: COPY_CHAT, failure: { reason: 'cancelled' } };
  if (state === 'nospace-failed') return { type: 'failed', job: 'wb-job', chat: COPY_CHAT, failure: { reason: 'not-enough-space', needBytes: 3 * GB, freeBytes: GB } as MeshFetchFailure };
  if (state === 'failed') return { type: 'failed', job: 'wb-job', chat: COPY_CHAT, failure: { reason: 'verify-failed' } as MeshFetchFailure };
  return null;
}
const copyListeners = new Set<(e: MeshFetchEvent) => void>();
/** Projects only on the other devices: `?away=some` (one can be turned on, one's device is off), `iphone` (a device that cannot hold project files), `coming` (the first one's copy is part way), `queued` (it waits its turn). */
const awayParam = (): string | null => (typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('away'));
const AWAY_PROJECTS = [
  { chatId: 'project:tax', name: 'Tax return 2026', devices: [{ name: 'Laptop', online: true }], bytes: 2_576_980_378, files: 48, chats: 3, available: true, usedAt: Date.now() - 2 * 86_400_000 },
  { chatId: 'project:photos', name: 'Photo book', devices: [{ name: 'Living room Mac mini', online: false }], bytes: null, available: false, usedAt: null },
];
/** `?away=gone&gone=…`: the page of a project whose folder is gone here: `on`, `off` (the other device is off), `run`, `wait` (it went off part way), `noroom`, `failed`, and what Locate folder finds: `unrelated`, `other`, `empty`. */
const goneParam = (): string | null => (typeof location === 'undefined' ? null : new URLSearchParams(location.search).get('gone'));
const GONE_ROW = () => ({ ...AWAY_PROJECTS[0], chatId: 'project:thesis', name: 'Thesis (old copy)', here: '/home/destin/Documents/thesis-old', available: goneParam() !== 'off', devices: [{ name: 'Laptop', online: goneParam() !== 'off' }] });
const goneEvent = (): MeshFetchEvent | null => {
  const v = goneParam(); const base = { job: 'wb-gone', chat: 'project:thesis' };
  if (v === 'run' || v === 'wait') return { ...base, type: 'progress', phase: v === 'run' ? 'downloading' : 'waiting', bytesDone: 1.2 * GB, bytesTotal: 2.4 * GB, holderName: 'Laptop' };
  if (v === 'noroom') return { ...base, type: 'failed', failure: { reason: 'not-enough-space', needBytes: 3 * GB, freeBytes: GB } as MeshFetchFailure };
  if (v === 'failed') return { ...base, type: 'failed', failure: { reason: 'verify-failed' } as MeshFetchFailure };
  return null;
};
const awayEvent = (): MeshFetchEvent | null => {
  const v = awayParam();
  if (v !== 'coming' && v !== 'queued') return null;
  return { type: 'progress', job: 'wb-away', chat: 'project:tax', phase: v === 'coming' ? 'downloading' : 'waiting', bytesDone: v === 'coming' ? 1.2 * GB : 0, bytesTotal: v === 'coming' ? 2.4 * GB : 0, holderName: v === 'coming' ? 'Laptop' : null, ...(v === 'queued' ? { queued: true as const } : {}) };
};
/** The practice chat's tab list entry for the copy screens: wb-1 shows the chat `wb-copy`, running without its project. */
export function withCopyChat<T extends { id: string }>(list: T[]): T[] {
  const c = copyParam();
  if (!c) return list;
  // WHY wb-2 for `done-late`: that practice chat has a reply still being written, so the switch really waits; for `done` the tab is not marked as running without its project, so nothing switches and the plain finished line stays
  const id = c === 'done-late' ? 'wb-2' : 'wb-1';
  return list.map((x) => (x.id === id ? { ...x, provider: 'claude', resumeSessionId: 'wb-copy', ...(c === 'done' ? {} : { projectNotHere: '/home/workbench/Budget planner' }) } : x));
}

/** `?mesh=flow` plays the engine's side for the saved click paths; `flow-partial` fails the second removal; `flow-pending` answers "saved, not yet confirmed"; a removal is accepted only for what its preview listed (as the engine does). */
export function createMeshMock(variant: string | null): MeshBridge {
  // WHY (Destin: the phone pictures read "This computer"): the app says "This phone" only when it runs as the Android app, so the phone samples run as it (`?phone=1`, and every `watch-phone`).
  // Set before anything draws; the phone samples are separate page loads, so it never leaks into a computer sample.
  // WHY guarded: the mock is also built by node tests that have no page (no `location`); with no page there are no switches
  const search = typeof location === 'undefined' ? '' : location.search;
  if (variant === 'watch-phone' || new URLSearchParams(search).get('phone') === '1') (window as { __PLATFORM__?: string }).__PLATFORM__ = 'android';
  // WHY cleared for the super-host states: `shoot` reuses one page for several screens, so a phone picture's platform would otherwise stay on for the computer picture taken next and hide its Make super-host item
  if (variant?.startsWith('sh-') && new URLSearchParams(search).get('phone') !== '1') delete (window as { __PLATFORM__?: string }).__PLATFORM__;
  const watchParam = variant === 'watch' || variant === 'watch-phone' ? new URLSearchParams(search).get('watch') : null;
  if (watchParam) seedWatch(variant === 'watch-phone', watchParam);
  // `?stuck=` = a chat that moved here and cannot run yet (the strips above the message box; the engine does not send these yet)
  const stuck = new URLSearchParams(search).get('stuck');
  const from = { id: 'laptop', name: new URLSearchParams(search).get('phone') === '1' ? 'Desktop' : 'Laptop' };
  setChatStuck('site-1', stuck === 'signin' ? { kind: 'signed-out', chatId: 'claude-code:site-1', from } : stuck === 'downloading' ? { kind: 'downloading' } : stuck === 'failed' ? { kind: 'failed', chatId: 'claude-code:site-1', from, detail: 'Claude Code exited with code 1.' } : null);
  const flow = !!variant && variant.startsWith('flow');
  const shVariant = !!variant && variant.startsWith('sh-');
  let s = meshVariant(flow ? 'list' : variant);
  if (flow) s = { ...s, devices: [DESKTOP, PHONE, LAPTOP, HOME] };
  const set = (m: Partial<MeshState>): void => { s = { ...s, ...m }; };
  const all = (): MeshDeviceRow[] => s.devices ?? [];
  const previews = new Map<string, Set<string>>();
  // `?bigfile=get|coming|waiting|full` = one large file of the project that is not on this device yet; `newer` = one is here and a newer one is coming
  const big = new URLSearchParams(search).get('bigfile');
  const bigRow = (state: MeshProjectFile['state'], done = 0): MeshProjectFile => ({ path: new URLSearchParams(search).get('bigpath') ?? 'survey-scans.pdf', size: 48_000_000, state, done, hasOld: big === 'newer', ...(state === 'cant-now' ? { from: 'Desktop' } : {}), ...(state === 'no-room' ? { need: 28_000_000, free: 20_000_000 } : {}) });
  let bigNow = big ? bigRow(({ get: 'not-here', coming: 'downloading', newer: 'downloading', waiting: 'cant-now', full: 'no-room' } as const)[big as 'get'] ?? 'not-here', big === 'coming' || big === 'newer' ? 30_000_000 : 0) : null;
  let pending = noticesFor(variant);
  // `?reach=unknown` = this device cannot tell who is on (with `?network=offline` it has no network; without, the server is not answering)
  const unknown = new URLSearchParams(search).get('reach') === 'unknown';
  return {
    state: async () => (unknown ? { ...s, whoIsOn: 'unknown' as const, devices: (s.devices ?? []).map((d) => (d.isThis ? d : { ...d, online: false, path: 'offline' as const, lastSeenMs: d.lastSeenMs ?? NOW - 40 * 60_000 })) } : s),
    watchedFiles: async () => ({ ok: false as const }),
    // the look-only terminal of a watched chat (`?mesh=watch`; `&watchTerm=fit` shows the phone's other width)
    watchTerminal: async (req) => ({ ok: true as const, rev: 1, ...(req.on && req.since !== 1 ? { screen: watchedScreen() } : {}) }),
    projectFiles: async (req: { folder: string }) => ({ ok: true as const, root: req.folder, files: bigNow ? [bigNow] : [] }),
    // WHY a fixed picture for `get`: a screen that opens the file must still show the arrow
    getProjectFile: async () => { if (bigNow && big !== 'get') bigNow = bigRow('downloading', bigNow.done); return { ok: !!bigNow }; },
    // `?unsent=1`: messages typed here for a watched chat that left before they went
    unsent: async () => (new URLSearchParams(location.search).get('unsent') !== '1' ? [] : ['Also add the total for October.', 'Then sort it by date.'].map((content, i) => ({ id: `u${i}`, content, text: content, attachments: [], timestamp: 0 }))),
    // the models of the device running a watched assistant chat
    watchCall: async () => ({ ok: true as const, result: { native: [['local', 'qwen', 'Qwen2.5 Coder 14B'], ['openrouter', 'qwen3', 'Qwen3 Coder'], ['openrouter', 'deepseek', 'DeepSeek V3']].map(([providerId, modelId, label]) => ({ providerId, modelId, label })), providerLabels: { local: 'Local Models', openrouter: 'OpenRouter' }, providerTypes: { local: 'local-engine', openrouter: 'openrouter' }, binding: { providerId: 'local', modelId: 'qwen' } } }),
    stopProjectFile: async () => { if (bigNow) bigNow = bigRow('not-here', bigNow.done); return { ok: !!bigNow }; },
    addOpen: async () => {
      if (flow) {
        set({ hosting: hosting('waiting') });
        setTimeout(() => { if (s.hosting?.stage === 'waiting') set({ hosting: hosting('asking', { who: { name: 'Tablet', platform: 'android' }, number: '472918', id: 'q1' }) }); }, 600);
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
    // Super-host stubs (phase 1): in the `sh-` states they move the practice role so the saved click paths can see the screens change; elsewhere they only answer ok.
    renameDevice: async (name) => { if (shVariant) set({ devices: all().map((d) => (d.isThis ? { ...d, name } : d)) }); return ok; },
    makeSuperHost: async () => { if (shVariant) set({ devices: all().map((d) => ({ ...d, superHost: d.isThis, unreachableMs: null })) }); return ok; },
    removeSuperHost: async () => { if (shVariant) set({ devices: all().map((d) => ({ ...d, superHost: false })) }); return ok; },
    staleAnswer: async () => ok,
    // `?watch=busy` never answers (the standard busy strip stays up); `?watch=failed` answers with a named reason (the standard error box).
    newChatOffer: async () => ({ ok: true, offer: {
      projects: [{ path: '/home/sam/projects/recipe-book', name: 'recipe-book' }],
      kinds: [{ kind: 'claude-code', refusal: null }, { kind: 'native', refusal: null }, { kind: 'antigravity', refusal: 'agy-missing' }],
      claudeModels: ['sonnet', 'opus', 'opus[1m]'], nativeModels: { providers: [], catalog: [] }, agyModels: [], defaults: { effort: 'medium', fast: false }, skipAllowed: true,
    } }),
    startChatOn: async () => ({ ok: true, chatId: 'claude:new' }),
    otherProjects: async () => (!awayParam() ? [] : new URLSearchParams(location.search).has('long')
      ? AWAY_PROJECTS.map((p) => (p.available ? p : { ...p, name: 'Family photo book for the thirtieth anniversary', devices: [{ name: 'Upstairs office desktop computer', online: false }] }))
      : awayParam() === 'gone' ? [GONE_ROW()] : awayParam() === 'iphone' ? AWAY_PROJECTS.map((p) => ({ ...p, filesNotHere: true as const })) : AWAY_PROJECTS),
    locateProject: async (req) => (goneParam() === 'unrelated' ? { ok: false, reason: 'unrelated' } : goneParam() === 'other' ? { ok: false, reason: 'other-project' }
      : goneParam() === 'empty' ? { ok: false, reason: 'empty' } : { ok: true, folder: req.folder }),
    fetchProjectFacts: async (req) => {
      if (req.chatId?.startsWith('project:')) return { ok: true, facts: { ...COPY_FACTS, chat: req.chatId, name: 'Tax return 2026', holderName: 'Laptop', holderNames: ['Laptop'] } };
      const c = copyParam();
      if (c === 'off') return { ok: false, failure: { reason: 'holder-offline', holderName: 'Desktop' } };
      if (c === 'nospace') return { ok: true, facts: { ...COPY_FACTS, needBytes: 3 * GB, freeBytes: GB, enough: false } };
      if (c === 'same') return { ok: true, facts: { ...COPY_FACTS, existing: true } };
      return { ok: true, facts: COPY_FACTS };
    },
    fetchProject: async () => {
      const emit = (e: MeshFetchEvent): void => { for (const l of copyListeners) l(e); };
      if (copyParam() === 'run') {
        // scripted: 0.4 GB, 1.1 GB, then the other device goes off (waiting), then back, then done
        const steps: Array<[number, MeshFetchEvent | null]> = [[400, copyEvent('copying')], [3000, copyEvent('waiting')], [6000, copyEvent('done')]];
        for (const [ms, e] of steps) if (e) setTimeout(() => emit(e), ms);
      }
      return { ok: true, job: 'wb-job' };
    },
    // Sync problems (owner deck project-copy-3 Q-1): `?problems=some` = three practice projects (a file over the limit, an update that has not arrived, a stopped one with the set-up-again button), `many` = 1,000 of them (the long-list pin)
    syncProblems: async () => {
      const v = new URLSearchParams(location.search).get('problems');
      const at = Date.now();
      if (v === 'many') return { ok: true as const, canResetup: true, projects: Array.from({ length: 1000 }, (_, i) => ({ project: `p${i}`, name: `project-${i}`, folder: `/home/destin/project-${i}`, items: [{ reason: 'file-kept-changing', path: `big-${i}.mov`, at }], chatIds: [] })) };
      if (v === 'stopped') return { ok: true as const, canResetup: true, projects: [{ project: 'pc', name: 'finances', folder: '/home/destin/youcoded-dev/youcoded', items: [{ reason: 'project-root-gone:history-gone', at }], chatIds: [] }] };
      if (v === 'diverged') return { ok: true as const, canResetup: true, projects: [{ project: 'pd', name: 'finances', folder: '/home/destin/youcoded-dev/youcoded', items: [{ reason: 'diverged', device: 'phone', at }], chatIds: [] }] };
      // newer files sit on a device that is off
      if (v === 'behind') return { ok: true as const, canResetup: false, projects: [{ project: 'ph', name: 'youcoded', folder: '/home/destin/youcoded-dev/youcoded', items: [{ reason: 'newer-files-elsewhere', device: 'desktop', at }], chatIds: [] }] };
      // the practice workspace's own project, for its label in Projects
      const here = v === 'here' ? { reason: 'update-never-arrived', device: 'phone', at } : v === 'windows' ? { reason: 'windows-name', path: 'What? notes.md', to: 'What notes.md', at } : v === 'notice' ? { reason: 'trash-failed', path: 'old-notes.txt', at } : null;
      // several files at once: the names from the approved picture
      const many = v === 'windows-many' || v === 'windows-left' ? ([['What? notes.md', 'What notes.md'], ['Budget: draft.xlsx', 'Budget- draft.xlsx'], ['Who is "Sam".txt', "Who is 'Sam'.txt"], ['Q3: plan.docx', 'Q3- plan.docx'], ['Why <this>.md', 'Why this.md'], ['A|B test.csv', 'AB test.csv'], ['aux.txt', '_aux.txt'], ['Ideas*.md', 'Ideas.md'], ['Notes: Monday.md', 'Notes- Monday.md'], ['Really?.png', 'Really.png'], ['9:00 call.md', '9-00 call.md'], ['Plan?.md', 'Plan.md']] as const).map(([path, to]) => ({ reason: 'windows-name', path, to, at })) : null;
      // `?problems=windows-here`: the Windows device's own view, which has none of these files to rename
      const onWindows = v === 'windows-here' ? ['What? notes.md', 'Budget: draft.xlsx', 'aux.txt'].map((path) => ({ reason: 'windows-name', path, device: 'home', at })) : null;
      // `?problems=capitals`: two names that differ only in capitals
      const capitals = v === 'capitals' ? [{ reason: 'capitals-name', path: 'notes.md', to: 'Notes.md', at }, { reason: 'capitals-rename', path: 'notes.md', to: 'notes 2.md', at }] : null;
      const items = capitals ?? many ?? onWindows ?? (here ? [here] : null);
      if (items) return { ok: true as const, canResetup: true, projects: [{ project: 'ph', name: 'youcoded', folder: '/home/destin/youcoded-dev/youcoded', items, chatIds: [] }] };
      if (v !== 'some') return { ok: true as const, canResetup: false, projects: [] };
      return { ok: true as const, canResetup: true, projects: [
        { project: 'pa', name: 'youcoded', folder: '/home/destin/youcoded', items: [{ reason: 'file-kept-changing', path: 'raw-video.mov', at }], chatIds: [] },
        { project: 'pb', name: 'notes', folder: '/home/destin/notes', items: [{ reason: 'update-never-arrived', device: 'phone', at }, { reason: 'history-rebuilt', at }, { reason: 'trash-failed', path: 'old-notes.txt', at }, { reason: 'repair-postponed', at }], chatIds: [] },
        { project: 'pc', name: 'finances', folder: '/home/destin/youcoded-dev/youcoded', items: [{ reason: 'project-root-gone:history-gone', at }], chatIds: [] },
      ] };
    },
    resetupProject: async () => ({ ok: true as const }),
    // `?problems=windows-left`: one was open, so it is left out
    renameForWindows: async () => { const left = new URLSearchParams(location.search).get('problems') === 'windows-left' ? ['Budget: draft.xlsx'] : []; return { ok: true as const, renamed: 12 - left.length, left }; },
    onSyncProblemsChanged: () => () => undefined,
    noteSwitched: async () => ({ ok: true }),
    cancelFetchProject: async () => { for (const l of copyListeners) l(copyEvent('stopped')!); return { ok: true }; },
    onFetchProjectEvent: (cb) => { copyListeners.add(cb); return () => { copyListeners.delete(cb); }; },
    fetchProjectActive: async () => { const e = goneEvent() ?? awayEvent() ?? copyEvent(copyParam() ?? ''); return { jobs: e ? [e] : [] }; },
    continueHere: async (req) => {
      if (watchParam === 'busy') return new Promise<MeshContinueResult>(() => undefined);
      // `?project=missing`: the chat's project is not on this device, so a plain "Continue here" is refused as project-missing (the popup shows), and the popup's own button (talkOnly) starts the chat here
      if (new URLSearchParams(location.search).get('project') === 'missing') return req.talkOnly ? { ok: true, sessionId: 'wb-continued', started: true } : { ok: false, failure: { reason: 'project-missing' } };
      if (watchParam === 'full') return { ok: false, failure: { reason: 'server-full' } };
      if (watchParam === 'failed') return { ok: false, failure: { reason: 'chat-unreachable' } };
      // from the Resume popup (names the chat): that chat's own id; from the chat view's strip (names a version): the practice chat, resumed here under a practice folder
      // `?move=model-resume`: the computer says, at the press, that it cannot run the Claude Code chat's model
      if (new URLSearchParams(location.search).get('move') === 'model-resume' && !req.model) return { ok: false, failure: { reason: 'model-missing', detail: 'claude-code' } };
      if (req.chatId) return meshChatsContinue(meshChatsVariant() ?? '', req.chatId, req.binding);
      return { ok: true, sessionId: 'wb-continued', resume: { projectSlug: 'wb-project', projectPath: '/home/workbench/project', provider: 'claude', model: null } };
    },
    // "Run it there" (watching deck 2): `?move=` picks what the practice facts say, `?watch=failed|busy` what the move does. The reply / commands lines come from the practice chat's own state, not from here.
    moveFacts: async (req) => {
      const m = new URLSearchParams(location.search).get('move');
      const to = all().find((d) => d.id === req.to);
      if (m === 'busy-facts') return new Promise(() => undefined);
      const facts: MeshMoveFacts = { chatId: 'claude-code:wb-1', targetName: to?.name ?? 'Phone', chatIsHere: watchParam === 'local', projectNotShared: m === 'notshared' || m === 'both', targetRefuses: m === 'refuses' ? 'project-missing' : m === 'model' || m === 'model-native' ? 'model-missing' : null, replyRunning: false, runtime: m === 'model-native' ? 'native' : 'claude-code',
        ...(m === 'model-native' && watchParam === 'local' ? { targetModels: { providers: [{ id: 'openrouter', label: 'OpenRouter', type: 'openrouter', ready: true as const }], catalog: [{ id: 'qwen/qwen3-coder', providerId: 'openrouter', label: 'Qwen3 Coder' }, { id: 'z-ai/glm-4.6', providerId: 'openrouter', label: 'GLM 4.6' }] } } : {}) };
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
    cancelMove: async () => ({ ok: true }),
    notices: async () => pending,
    ackNotices: async (keys) => { pending = pending.filter((n) => !n.keys.every((k) => keys.includes(k))); return ok; },
    onStateChanged: () => () => {},
    onNoticesChanged: () => () => {},
    onSettingsArrived: () => () => {},
    // The Resume list's chats (mesh-chats.ts): the practice facts; opening a chat that is on shows nothing more here (the browser just closes); Continue here answers the chat's own id.
    chats: async () => {
      const v = meshChatsVariant();
      if (v) return meshChatsFacts(v);
      // `?stopped=1`: the watched chat's file is no longer followed.
      if (new URLSearchParams(location.search).get('stopped')) return [{ ...meshChatsFacts('chats')[0], chatId: 'claude-code:wb-1', syncStopped: true as const }];
      // `?behind=N`: this device knows the watched chat's off device holds N newer lines.
      const behindBy = Number(new URLSearchParams(location.search).get('behind'));
      return behindBy ? [{ ...meshChatsFacts('chats')[0], chatId: 'claude-code:wb-1', behindBy, deviceOnline: false, isThisDevice: false }] : [];
    },
    openChat: async (chatId: string) => {
      if (neverAnswers()) return new Promise<never>(() => undefined);
      return meshChatsVariant() === 'chats-project' && meshChatsFacts('chats-project').some((f) => f.chatId === chatId && !f.deviceOnline) ? { ok: false as const, reason: 'device-offline' } : { ok: true as const, sessionId: 'wb-watched' };
    },
    cancelOpenChat: async () => ({ ok: false as const, reason: 'not-wanted' }),
    // Restore from backup (walkthrough-1 Q-1): the practice answer brings 12 chats
    restoreFromGithub: async () => ({ ok: true as const, notOnDevice: 12, keptAsVersion: 0, complete: true }),
    restoreFromBackup: async () => ({ ok: true as const, notOnDevice: 12, keptAsVersion: 0, complete: true }),
    // design-2 S-3: removed files held on this phone (the `?mesh=trash` variants); one restore keeps its name taken
    trashList: async () => ({ ok: true as const, projects: [{ project: 'p1', name: 'Thesis', files: [{ id: 't1', path: 'notes/draft.md', removedMs: Date.now() - 86_400_000, size: 1200 }, { id: 't2', path: 'chapter-2.docx', removedMs: Date.now() - 3 * 86_400_000, size: 52000 }] }, { project: 'p2', name: 'Garden plan', files: [{ id: 't3', path: 'beds.png', removedMs: Date.now() - 7 * 86_400_000, size: 880000 }] }] }),
    trashRestore: async (ids: string[]) => ({ ok: true as const, restored: ids.map((id) => ({ id, path: 'notes/draft.md', keptAs: 'notes/draft (restored).md' })), failed: [] }),
    trashRestoreAll: async () => ({ ok: true as const, restored: [], failed: [] }),
    // the phone's background-running ask (design-2 S-1): available, off, not asked yet
    batteryExemptionStatus: async () => ({ available: true, on: false }),
    batteryExemptionRequest: async () => ({ ok: true }),
    // WHY shown for `host-added`: that screen photographs the Devices list right after pairing; the popup would cover it (it has its own screens, settings/devices-battery*). The pairing flow (`mesh=flow`) still asks, as the journey checks.
    batteryAskShown: async () => ({ shown: variant === 'host-added' }),
    setBatteryAskShown: async () => ({ ok: true }),
    directGet: async () => ({ enabled: true, available: true }),
    directSet: async (enabled: boolean) => ({ enabled, available: true }),
    setCloudCaching: async (on: boolean) => { set({ cloudCaching: on }); return ok; },
    resumeSecondVersion: async () => ({ ok: true as const, sessionId: 'resumed-version' }),
    deleteSecondVersion: async () => ok,
    setKeepOldChats: async (on: boolean) => { set({ keepOldChats: on }); return ok; },
    directAskShown: async () => ({ shown: true }),
    setDirectAskShown: async (shown: boolean) => ({ shown }),
    // Try again on a failed upload: the practice engine answers ok
    backupNow: async () => ({ ok: true as const }),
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
  // `?watchId=wb-2`: the assistant chat is the watched one
  applyWatchState({ sessionId: new URLSearchParams(location.search).get('watchId') ?? 'wb-1', hostDevice, version: 'aa', state, ...(new URLSearchParams(location.search).has('behind') ? { chatId: 'claude-code:wb-1' } : {}) });
  if (scene === 'notsent') noteNotSent('wb-1', 'host-offline');
}
