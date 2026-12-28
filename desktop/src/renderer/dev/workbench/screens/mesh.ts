// The Mesh's Devices screens (design 2.4), every state, for `shoot`. The states are the mock's `?mesh=<state>` switch
// (dev/workbench/mesh-mock.ts); the opened ones click through the real buttons like a person would.
import type { ScreenEntry } from './types';

const PHONE = { width: 390, height: 844 };
const dlg = (state: string, e: Partial<ScreenEntry>): ScreenEntry[] => {
  const name = `settings/devices#${state}`;
  const base: ScreenEntry = { name, tags: ['settings', 'dialog', 'mesh'], mark: 'settings/devices', ...e };
  return [base, { ...base, name: `${name}-phone`, viewport: PHONE }];
};
const ADD = 'Add a device';
const JOIN = 'Join another set of devices';
const COG = { do: 'click', target: { role: 'button', label: 'This device settings' } };
const item = (label: string) => ({ do: 'click', target: { role: 'menuitem', label } });
const sh = (state: string, mesh: string, open?: ScreenEntry['open'], phoneToo = true): ScreenEntry[] => {
  const [c, p] = dlg(state, { ...params(mesh), ...(open ? { open } : {}) });
  // WHY no phone twin for the confirm window: a phone's cog offers Rename only, so that window cannot be reached there
  return phoneToo ? [c, { ...p, params: { mesh, phone: '1' } }] : [c];
};
const row = (n: string) => `Remove ${n}`;
const params = (mesh: string, more: Record<string, string> = {}) => ({ params: { mesh, ...more } });

// A chat that runs on another device (watching deck W-1..W-9, chats-3 O-2): the status-bar chip and the thin strip above the message box, on the computer and on the phone.
// WHY every one waits (waitMs): the chip and strip appear after three asynchronous steps (is the Mesh on, the code arriving, the device list), so a picture taken the instant the chat shows would miss them.
// The computer is the Desktop with the Phone beside it; the phone is the Phone with the Desktop beside it (dev/workbench/mesh-mock.ts seeds the chat's state from `?watch=`).
const watchChat = (scene: string, wait?: number): ScreenEntry[] => {
  const name = `chat#mesh-watch-${scene}`;
  const tags = ['chat', 'view', 'mesh'];
  return [
    { name, tags, session: 'wb-1', params: { mesh: 'watch', watch: scene }, waitMs: wait ?? 800 },
    { name: `${name}-phone`, tags: [...tags, 'narrow'], session: 'wb-1', viewport: PHONE, params: { mesh: 'watch-phone', watch: scene }, waitMs: wait ?? 800 },
  ];
};

// The device chip's menu and the popup that asks before a chat moves (watching deck 2, T-3..T-5). Every state, on the computer and on the phone.
// The practice chat wb-1 is a Claude Code chat that is idle; wb-2 is the native chat with a reply still being written, and with `seed` it also has background commands running, so the popup lines that come from
// the window's own chat state are real. `move=` picks what the engine's facts say (dev/workbench/mesh-mock.ts).
const chip = (name: string) => ({ do: 'click', target: { role: 'button', label: name } });
const CHIP_HERE = 'This chat runs on this device. Devices';
const menuScenes = (name: string, o: { session?: string; watch: string; more?: Record<string, string>; steps: ScreenEntry['open']; mark?: string }): ScreenEntry[] => {
  const tags = ['chat', 'view', 'mesh'];
  const mk = (phone: boolean): ScreenEntry => ({
    name: phone ? `${name}-phone` : name, tags: phone ? [...tags, 'narrow'] : tags, session: o.session ?? 'wb-1', ...(phone ? { viewport: PHONE } : {}),
    params: { mesh: phone ? 'watch-phone' : 'watch', watch: o.watch, ...(o.more ?? {}) }, waitMs: 800, open: o.steps, ...(o.mark ? { mark: o.mark } : {}),
  });
  return [mk(false), mk(true)];
};
const MOVE = 'chat/mesh-move-confirm';
// WHY no steps to open the popup: `shoot` opens it by its name (the chip registers an opener), for the first device the chat is not on: the Phone from the computer, the Desktop from the phone.
// `confirm` presses the main button, which is named after that device.
const moveFrom = (state: string, o: { session?: string; more?: Record<string, string>; confirm?: boolean; quiet?: boolean } = {}): ScreenEntry[] => menuScenes(`${MOVE}#${state}`, {
  // `quiet` = a chat with nothing running (the `site` practice scenario with its conversation emptied), so the popup has only the facts the screen names
  session: o.session, watch: 'local', more: { ...(o.quiet ? { seed: 'none' } : {}), ...o.more }, mark: MOVE, steps: [],
}).map((e) => (o.quiet ? { ...e, scenario: 'site' as const, session: 'site-1' } : e)).map((e) => (o.confirm ? { ...e, open: [{ do: 'click', target: { role: 'button', label: e.name.endsWith('-phone') ? 'Move to Desktop' : 'Move to Phone' } }] } : e))
  // WHY Escape leaves the popup open while the move is running: the move cannot be taken back half way, so the popup refuses every way out until it finishes (Dialog `busy`)
  .map((e) => (state === 'busy' ? { ...e, escapeStepsBack: 'a move in progress cannot be dismissed: Escape and the close mark do nothing until it finishes' } : e));

const watchedTerminal = (name: string, more: Record<string, string>): ScreenEntry[] => [
  { name, tags: ['chat', 'view', 'mesh'], session: 'wb-1', params: { mesh: 'watch', watch: 'live', ...more }, waitMs: 1500 },
  { name: `${name}-phone`, tags: ['chat', 'view', 'mesh', 'narrow'], session: 'wb-1', viewport: PHONE, params: { mesh: 'watch-phone', watch: 'live', ...more }, waitMs: 1500 },
];

export const MESH: readonly ScreenEntry[] = [
  // the look-only terminal of a chat another device runs; on the phone both widths (full size moved sideways; `watchTerm=fit` = shrunk)
  ...watchedTerminal('chat/terminal-watched#live', {}),
  ...watchedTerminal('chat/terminal-watched#offline', { watch: 'offline' }),
  { name: 'chat/terminal-watched#fit-phone', tags: ['chat', 'view', 'mesh', 'narrow'], session: 'wb-1', viewport: PHONE, params: { mesh: 'watch-phone', watch: 'live', watchTerm: 'fit' }, waitMs: 1500 },
  // the menu of devices: a chat on another device (that device is the chosen row), and a chat on this one; the off device is greyed in both
  // (on the phone the chat runs on the Desktop, so its chip is named after that)
  ...menuScenes('chat#mesh-menu-other', { watch: 'live', steps: [chip('This chat runs on Phone. Devices')] }).map((e) => (e.name.endsWith('-phone') ? { ...e, open: [chip('This chat runs on Desktop. Devices')] } : e)),
  ...menuScenes('chat#mesh-menu-here', { watch: 'local', steps: [chip(CHIP_HERE)] }),
  // the popup, one state each
  ...moveFrom('plain', { quiet: true }),
  ...moveFrom('reply', { session: 'wb-2' }),
  // the person confirmed with the reply still running: the move waits (the wait line, OK leaves it waiting, Cancel drops it)
  ...moveFrom('pending', { session: 'wb-2', confirm: true, more: { move: 'pending' } }),
  ...moveFrom('commands', { session: 'wb-1', more: { seed: 'bubbles-background-cc' } }),
  ...moveFrom('model', { quiet: true, more: { move: 'model' } }),
  // an assistant chat whose model the other device lacks: the model chooser with THAT device's models
  ...moveFrom('model-native', { quiet: true, more: { move: 'model-native' } }).map((e) => ({ ...e, mark: 'chat/resume/pick-model' })),
  // the project is not on the device the chat is going to: the project window, naming that device, and its confirmation
  ...moveFrom('plain', { quiet: true, more: { move: 'refuses' } }).map((e) => ({ ...e, name: e.name.replace(`${MOVE}#plain`, `${MOVE}#project`), mark: 'chat/talk-offer' })),
  ...moveFrom('busy', { quiet: true, more: { move: 'busy' }, confirm: true }),
  ...moveFrom('failed', { quiet: true, more: { move: 'failed' }, confirm: true }),
  // bringing a chat that runs on another device here
  ...menuScenes(`${MOVE}#here`, { watch: 'live', mark: MOVE, steps: [] }),
  // the offer for a chat whose project is not on this device (owner deck mesh-sync-talk-only-offer): opened by its name from the watch strip, on the computer and on the phone
  ...menuScenes('chat/talk-offer#main', { watch: 'live', more: { project: 'missing' }, mark: 'chat/talk-offer', steps: [] }),
  // the same offer on an iPhone, which cannot keep project files: no second button
  { name: 'chat/talk-offer#iphone', tags: ['chat', 'dialog', 'mesh', 'narrow'], session: 'wb-1', viewport: PHONE, params: { mesh: 'watch-phone', watch: 'live', project: 'missing', ios: '1' }, mark: 'chat/talk-offer', waitMs: 1500 },
  // project copy (owner decks mesh-sync-project-copy and -2): the offer with its second button, the one-card confirmation, the strip above the message box in every state. `copy=` scripts the engine (dev/workbench/mesh-mock.ts).
  ...menuScenes('chat/talk-offer#off', { watch: 'live', more: { project: 'missing', copy: 'off' }, mark: 'chat/talk-offer', steps: [] }),
  // the hover hint on the greyed second button: it must hang outside the button group and cover no label
  ...menuScenes('chat/talk-offer#off-hint', { watch: 'live', more: { project: 'missing', copy: 'off' }, mark: 'chat/talk-offer', steps: [{ do: 'hover', target: { role: 'button', label: 'Enable sync for this project' } }] }).map((e) => ({ ...e, waitMs: 2500 })),
  ...menuScenes('chat/project-copy#confirm', { watch: 'live', more: { project: 'missing' }, mark: 'chat/project-copy', steps: [] }),
  ...menuScenes('chat/project-copy#same', { watch: 'live', more: { project: 'missing', copy: 'same' }, mark: 'chat/project-copy', steps: [] }),
  ...menuScenes('chat/project-copy#confirm-nospace', { watch: 'live', more: { project: 'missing', copy: 'nospace' }, mark: 'chat/project-copy', steps: [] }),
  ...['copying', 'preparing', 'checking', 'placing', 'waiting', 'done', 'done-late', 'stopped', 'nospace-failed', 'failed'].flatMap((x) => {
    const tags = ['chat', 'view', 'mesh'];
    // WHY sameAs: "checking" and "placing" are two engine steps after the last byte that the bar draws identically on purpose (same words, same busy look, no sizes) — the screen check would otherwise flag them as a stale look-alike
    const same = (suffix: string) => (x === 'placing' ? { sameAs: { name: `chat#copy-checking${suffix}`, why: 'checking and placing are drawn the same: the finishing steps show no sizes' } } : {});
    return [
      { name: `chat#copy-${x}`, tags, session: x === 'done-late' ? 'wb-2' : 'wb-1', params: { mesh: 'watch', watch: 'local', copy: x }, waitMs: 1000, ...same('') },
      { name: `chat#copy-${x}-phone`, tags: [...tags, 'narrow'], session: x === 'done-late' ? 'wb-2' : 'wb-1', viewport: PHONE, params: { mesh: 'watch-phone', watch: 'local', copy: x }, waitMs: 1000, ...same('-phone') },
    ] as ScreenEntry[];
  }),
  ...['local', 'live', 'offline', 'notsent', 'update', 'closed'].flatMap((x) => watchChat(x)),
  // WHY these two (once chat#mesh-watch-busy and -failed) are the confirmation's own screens now (DECISIONS §4: the strip's "Continue here" asks first): the busy wait and the failure show INSIDE the confirmation after its button is pressed, so the picture is the confirmation, opened by its name and confirmed.
  ...menuScenes(`${MOVE}#continue-busy`, { watch: 'busy', mark: MOVE, steps: ['Continue here'] }),
  ...menuScenes(`${MOVE}#continue-failed`, { watch: 'failed', mark: MOVE, steps: ['Continue here'] }),
  ...watchChat('connecting', 2200),
  // q7#Q-1: the off device is known to hold newer lines, in the strip and in the Continue here question
  { name: 'chat#mesh-watch-behind', tags: ['chat', 'view', 'mesh'], session: 'wb-1', params: { mesh: 'watch', watch: 'offline', behind: '120' }, waitMs: 1500 },
  // messages that did not go before the chat left: "Not sent"
  // this device cannot tell who is on (`-nonet` = no network, `-noserver` = server not answering): the strip, the device menu, the popup, the Devices list and New chat's "Runs on"
  ...menuScenes('chat#mesh-watch-nonet', { watch: 'offline', more: { reach: 'unknown', network: 'offline' }, steps: [] }),
  ...menuScenes('chat#mesh-watch-noserver', { watch: 'offline', more: { reach: 'unknown' }, steps: [] }),
  ...menuScenes('chat#mesh-menu-nonet', { watch: 'offline', more: { reach: 'unknown', network: 'offline' }, steps: [chip('This chat runs on Laptop. Devices')] }),
  { name: 'settings/devices#nonet', tags: ['settings', 'dialog', 'mesh'], ...params('list', { reach: 'unknown', network: 'offline' }), mark: 'settings/devices' },
  { name: 'settings/devices#nonet-phone', tags: ['settings', 'dialog', 'mesh', 'narrow'], viewport: PHONE, mark: 'settings/devices', params: { mesh: 'list', reach: 'unknown', network: 'offline', phone: '1' } },
  { name: 'welcome#runs-on-nonet', tags: ['view', 'mesh'], scenario: 'empty', params: { mesh: 'list', reach: 'unknown', network: 'offline' }, waitMs: 1200, open: [chip('Runs on')], mark: 'welcome' },
  { name: 'welcome#runs-on-nonet-phone', tags: ['view', 'mesh', 'narrow'], scenario: 'empty', viewport: PHONE, params: { mesh: 'list', reach: 'unknown', network: 'offline', phone: '1' }, waitMs: 1200, open: [chip('Runs on')], mark: 'welcome' },
  { name: 'chat#mesh-unsent', tags: ['chat', 'view', 'mesh'], session: 'wb-1', params: { mesh: 'watch', watch: 'live', unsent: '1' }, waitMs: 1500 },
  { name: 'chat#mesh-unsent-phone', tags: ['chat', 'view', 'mesh', 'narrow'], session: 'wb-1', viewport: PHONE, params: { mesh: 'watch-phone', watch: 'live', unsent: '1' }, waitMs: 1500 },
  // a watched assistant chat: the running device's models; that device off dims the button
  { name: 'chat/model-picker#mesh-watched', tags: ['chat', 'dialog', 'mesh'], session: 'wb-2', params: { mesh: 'watch', watch: 'live', watchId: 'wb-2' }, waitMs: 1000, mark: 'chat/model-picker' },
  { name: 'chat#mesh-model-off', tags: ['chat', 'view', 'mesh'], session: 'wb-2', params: { mesh: 'watch', watch: 'offline', watchId: 'wb-2' }, waitMs: 1000 },
  { name: 'chat#mesh-model-off-phone', tags: ['chat', 'view', 'mesh', 'narrow'], session: 'wb-2', viewport: PHONE, params: { mesh: 'watch-phone', watch: 'offline', watchId: 'wb-2' }, waitMs: 1000 },
  { name: 'settings/devices', tags: ['settings', 'dialog', 'mesh'], ...params('list'), sameAs: { name: 'settings/devices#list', why: 'the plain name is the list; #list is the same screen kept beside the other states' } },
  { name: 'settings#devices-row', tags: ['settings', 'drawer', 'mesh'], ...params('list') },
  { name: 'settings#devices-row-phone', tags: ['settings', 'drawer', 'mesh'], ...params('list'), viewport: PHONE, mark: 'settings' },
  // the Mesh is switched on but could not start: the Devices row says so (general error, no invented cause)
  ...dlg('start-failed', params('start-failed')),
  { name: 'settings/devices#update-others', tags: ['settings', 'dialog', 'mesh'], params: { mesh: 'list', updateOthers: '1' }, mark: 'settings/devices' },
  { name: 'chat#update-others', tags: ['chat', 'view', 'mesh'], session: 'wb-1', params: { mesh: 'list', updateOthers: '1' }, waitMs: 800 },
  { name: 'chat#update-others-phone', tags: ['chat', 'view', 'mesh', 'narrow'], session: 'wb-1', viewport: PHONE, params: { mesh: 'list', updateOthers: '1', phone: '1' }, waitMs: 800 },
  { name: 'settings/devices/about', tags: ['settings', 'dialog', 'mesh'], ...params('list') },
  { name: 'settings/devices/about#phone', tags: ['settings', 'dialog', 'mesh', 'narrow'], viewport: PHONE, mark: 'settings/devices/about', ...params('list') },
  ...dlg('nosafe', params('start-failed-nosafe')),
  ...dlg('sh-catching', params('sh-catching')),
  { name: 'settings/appearance#theme-sync', tags: ['settings', 'dialog', 'mesh'], ...params('list'), mark: 'settings/appearance' },
  { name: 'projects#newer-elsewhere', tags: ['view', 'mesh'], params: { mesh: 'list', problems: 'behind' }, waitMs: 1200, mark: 'projects' },
  { name: 'projects/switcher#newer-elsewhere', tags: ['dialog', 'mesh'], params: { mesh: 'list', problems: 'behind' }, waitMs: 1200, mark: 'projects/switcher' },
  ...menuScenes(`${MOVE}#continue-full`, { watch: 'full', mark: MOVE, steps: ['Continue here'] }),
  // design-2 S-1: the one-time popup after pairing a phone
  { name: 'settings/devices-battery', tags: ['settings', 'dialog', 'mesh'], ...params('list') },
  { name: 'settings/devices-battery#phone', tags: ['settings', 'dialog', 'mesh', 'narrow'], viewport: PHONE, mark: 'settings/devices-battery', ...params('list') },
  // design-2 S-2: this phone must be paired again: the red box in Devices, and the window on opening the app
  ...dlg('repair', params('repair')),
  { name: 'settings/devices-repair', tags: ['settings', 'dialog', 'mesh'], ...params('repair') },
  { name: 'settings/devices-repair#phone', tags: ['settings', 'dialog', 'mesh', 'narrow'], viewport: PHONE, mark: 'settings/devices-repair', ...params('repair') },
  // away longer than the relay keeps things (mesh deck round 4)
  { name: 'settings/devices-away', tags: ['settings', 'dialog', 'mesh'], ...params('away') },
  { name: 'settings/devices-away#phone', tags: ['settings', 'dialog', 'mesh', 'narrow'], viewport: PHONE, mark: 'settings/devices-away', params: { mesh: 'away', phone: '1' } },
  // the window on a device that followed a join
  { name: 'settings/devices-paired', tags: ['settings', 'dialog', 'mesh'], ...params('notice-followed') },
  { name: 'settings/devices-paired#phone', tags: ['settings', 'dialog', 'mesh', 'narrow'], viewport: PHONE, mark: 'settings/devices-paired', params: { mesh: 'notice-followed', phone: '1' } },
  // the pairing window on the joining device while it is not told the other device's name
  ...dlg('join-unnamed', params('join-unnamed')),
  // a chat that moved here and cannot run yet: the strip above the message box
  ...['signin', 'downloading', 'failed'].flatMap((x): ScreenEntry[] => {
    const name = `chat#mesh-stuck-${x}`;
    const base: ScreenEntry = { name, tags: ['chat', 'view', 'mesh'], scenario: 'site', session: 'site-1', params: { mesh: 'list', stuck: x }, waitMs: 1200 };
    return [base, { ...base, name: `${name}-phone`, tags: ['chat', 'view', 'mesh', 'narrow'], viewport: PHONE, params: { mesh: 'list', stuck: x, phone: '1' } }];
  }),
  // design-2 S-4 / S-5: the same-wifi switch row, and the small window before the computer's own network question (Windows and Mac)
  ...dlg('direct', params('direct')),
  ...dlg('direct-off', params('direct-off')),
  { name: 'settings/devices-direct-ask', tags: ['settings', 'dialog', 'mesh'], ...params('direct-off', { os: 'win32' }) },
  { name: 'settings/devices-direct-ask#phone', tags: ['settings', 'dialog', 'mesh', 'narrow'], viewport: PHONE, mark: 'settings/devices-direct-ask', ...params('direct-off', { os: 'win32' }) },
  // C-1: the list
  ...dlg('list', params('list')),
  // design-2 S-6: the box at the top of Devices while a paired device's clock is off
  ...dlg('clock', params('clock')),
  ...dlg('clock-ahead', params('clock-ahead')),
  ...dlg('list-several', params('several')),
  ...dlg('list-one', params('one')),
  ...dlg('list-unpaired', params('unpaired')),
  // C-2: Add a device (stacked). Destin, devices built-screens deck, R-3, 2026-12-07: a code that runs out is replaced on its own, so there is no picture of an expired one.
  ...dlg('add', { ...params('add-waiting'), open: [ADD] }),
  // C-3: Join (scan with a link to type). A computer with no camera opens the typing screen directly: it looks the same as #join-type (the back arrow then returns to the list), so it has no picture of its own (tests/mesh-devices-screens.test.tsx covers it).
  ...dlg('join-scan', { ...params('list', { camera: 'fake' }), open: [JOIN] }),
  ...dlg('join-type', { ...params('list', { camera: 'fake' }), open: [JOIN, 'Type a code instead'] }),
  // B-4: the matching number, both sides
  ...dlg('ask', params('asking')),
  ...dlg('join-number', params('join-number')),
  ...dlg('join-adding', params('join-adding')),
  ...dlg('join-connecting', params('join-connecting')),
  // B-5: what each side holds, on both devices
  ...dlg('ask-counts', { ...params('asking-combine'), open: ['Pair'] }),
  ...dlg('join-counts', { ...params('join-combine'), open: ['Pair'] }).map((e) => ({ ...e, sameAs: { name: e.name.replace('#join-counts', '#ask-counts'), why: 'both sides are asked the same question with the same numbers' } })),
  ...dlg('join-counts-one-side', { ...params('join-combine-one'), open: ['Pair'] }),
  // the new device's own yes, and the adding device while it waits for that yes (the number stays up)
  ...dlg('join-confirm', params('join-confirm')),
  ...dlg('host-waiting', params('host-waiting')),
  ...dlg('host-added', params('host-added')),
  // C-7 and C-8: remove, and the devices it added (unticked, then one ticked)
  ...dlg('remove', { ...params('list'), open: [row('Laptop')] }),
  ...dlg('remove-added', { ...params('several'), open: [row('Phone')] }),
  ...dlg('remove-added-ticked', { ...params('several'), open: [row('Phone'), { do: 'click', target: { role: 'checkbox', label: 'Also remove Laptop' } }] }),
  // failures the engine names
  // Super-host (phase 1, approved pictures cog-menu / confirm / tag / quiet / warn). The `-phone` twin runs the same state as the phone (`?phone=1`: this device is the phone).
  ...(['sh-one', 'sh-none', 'sh-on', 'sh-quiet', 'sh-down', 'sh-long'] as const).flatMap((m) => sh(m, m).map((e) =>
    // WHY sameAs: with only this device in the set, the super-host rows and the plain list draw the same screen (no other device can hold the role, so there is nothing extra to show)
    m === 'sh-one' ? { ...e, sameAs: { name: e.name.replace('#sh-one', '#list-one'), why: 'one device alone: the super-host rows add nothing, so the screen is the same as the plain one-device list' } } : e)),
  // WHY no phone twin for sh-here: a phone cannot hold the role
  ...sh('sh-here', 'sh-here', undefined, false),
  ...(['sh-one', 'sh-none'] as const).flatMap((m) => sh(`${m}-cog`, m, [COG])),
  ...sh('sh-here-cog', 'sh-here', [COG], false),
  ...sh('sh-confirm-first', 'sh-none', [COG, item('Make super-host')], false),
  ...sh('sh-confirm-move', 'sh-on', [COG, item('Make super-host')], false),
  ...sh('sh-rename', 'sh-one', [COG, item('Rename')]),
  ...dlg('join-wrong', params('join-wrong')),
  ...dlg('join-closed', params('join-closed')),
  ...dlg('join-error', params('join-error')),
  // C-9: not on for 30 days (a popup of its own, shown by the app, not from Settings)
  { name: 'settings/devices-stale', tags: ['settings', 'dialog', 'mesh'], ...params('stale') },
  { name: 'settings/devices-stale#phone', tags: ['settings', 'dialog', 'mesh'], ...params('stale'), viewport: PHONE, mark: 'settings/devices-stale' },
];
