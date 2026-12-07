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
const row = (n: string) => `Remove ${n}`;
const params = (mesh: string, more: Record<string, string> = {}) => ({ params: { mesh, ...more } });

// A chat that runs on another device (watching deck W-1..W-9, chats-3 O-2): the status-bar chip and the thin strip above the message box, on the computer and on the phone.
// WHY every one waits (waitMs): the chip and strip appear after three asynchronous steps (is the Mesh on, the code arriving, the device list), so a picture taken the instant the chat shows would miss them.
// The computer is the Desktop with the Phone beside it; the phone is the Phone with the Desktop beside it (dev/workbench/mesh-mock.ts seeds the chat's state from `?watch=`).
const watchChat = (scene: string, wait?: number): ScreenEntry[] => {
  const name = `chat#mesh-watch-${scene}`;
  const tags = ['chat', 'view', 'mesh'];
  return [
    { name, tags, session: 'wb-1', params: { mesh: 'watch', watch: scene }, waitMs: wait ?? 800, ...(scene === 'busy' || scene === 'failed' ? { open: ['Continue here'] } : {}) },
    { name: `${name}-phone`, tags: [...tags, 'narrow'], session: 'wb-1', viewport: PHONE, params: { mesh: 'watch-phone', watch: scene }, waitMs: wait ?? 800, ...(scene === 'busy' || scene === 'failed' ? { open: ['Continue here'] } : {}) },
  ];
};

export const MESH: readonly ScreenEntry[] = [
  ...['local', 'live', 'offline', 'notsent', 'update', 'closed', 'busy', 'failed'].flatMap((x) => watchChat(x)),
  ...watchChat('connecting', 2200),
  { name: 'settings/devices', tags: ['settings', 'dialog', 'mesh'], ...params('list'), sameAs: { name: 'settings/devices#list', why: 'the plain name is the list; #list is the same screen kept beside the other states' } },
  { name: 'settings#devices-row', tags: ['settings', 'drawer', 'mesh'], ...params('list') },
  { name: 'settings#devices-row-phone', tags: ['settings', 'drawer', 'mesh'], ...params('list'), viewport: PHONE, mark: 'settings' },
  // C-1: the list
  ...dlg('list', params('list')),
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
  ...dlg('join-connecting', params('join-connecting')),
  // B-5: what each side holds, on both devices
  ...dlg('ask-counts', { ...params('asking-combine'), open: ['Add this device'] }),
  // WHY: with the lines under the two groups gone (Destin, devices built-screens deck R-6), the joining
  // side's phone Combine screen draws the same picture as the asking side's.
  ...dlg('join-counts', params('join-combine')).map((e) => e.name.endsWith('-phone')
    ? { ...e, sameAs: { name: 'settings/devices#ask-counts-phone', why: 'both sides of Combine show the same card on a phone' } }
    : e),
  ...dlg('host-added', params('host-added')),
  // C-7 and C-8: remove, and the devices it added (unticked, then one ticked)
  ...dlg('remove', { ...params('list'), open: [row('Laptop')] }),
  ...dlg('remove-added', { ...params('several'), open: [row('Phone')] }),
  ...dlg('remove-added-ticked', { ...params('several'), open: [row('Phone'), { do: 'click', target: { role: 'checkbox', label: 'Also remove Laptop' } }] }),
  // failures the engine names
  ...dlg('join-wrong', params('join-wrong')),
  ...dlg('join-closed', params('join-closed')),
  ...dlg('join-error', params('join-error')),
  // C-9: not on for 30 days (a popup of its own, shown by the app, not from Settings)
  { name: 'settings/devices-stale', tags: ['settings', 'dialog', 'mesh'], ...params('stale') },
  { name: 'settings/devices-stale#phone', tags: ['settings', 'dialog', 'mesh'], ...params('stale'), viewport: PHONE, mark: 'settings/devices-stale' },
];
