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

export const MESH: readonly ScreenEntry[] = [
  { name: 'settings/devices', tags: ['settings', 'dialog', 'mesh'], ...params('list') },
  { name: 'settings#devices-row', tags: ['settings', 'drawer', 'mesh'], ...params('list') },
  { name: 'settings#devices-row-phone', tags: ['settings', 'drawer', 'mesh'], ...params('list'), viewport: PHONE, mark: 'settings' },
  // C-1: the list
  ...dlg('list', params('list')),
  ...dlg('list-several', params('several')),
  ...dlg('list-one', params('one')),
  ...dlg('list-unpaired', params('unpaired')),
  // C-2: Add a device (stacked), and the code that ran out
  ...dlg('add', { ...params('add-waiting'), open: [ADD] }),
  ...dlg('add-expired', { ...params('add-expired'), open: [ADD] }),
  // C-3: Join (scan with a link to type), and a computer with no camera
  ...dlg('join-scan', { ...params('list', { camera: 'fake' }), open: [JOIN] }),
  ...dlg('join-type', { ...params('list', { camera: 'fake' }), open: [JOIN, 'Type a code instead'] }),
  ...dlg('join-type-nocamera', { ...params('list'), open: [JOIN] }),
  ...dlg('join-unpaired', params('unpaired')),
  // B-4: the matching number, both sides
  ...dlg('ask', params('asking')),
  ...dlg('join-number', params('join-number')),
  ...dlg('join-connecting', params('join-connecting')),
  // B-5: what each side holds, on both devices
  ...dlg('ask-counts', { ...params('asking-combine'), open: ['Add this device'] }),
  ...dlg('join-counts', params('join-combine')),
  // B-6: the unlock
  ...dlg('unlock-add', { ...params('asking'), open: ['Add this device'] }),
  ...dlg('host-added', params('host-added')),
  // C-7 and C-8: remove, and the devices it added (unticked, then one ticked)
  ...dlg('remove', { ...params('list'), open: [row('Laptop')] }),
  ...dlg('remove-added', { ...params('several'), open: [row('Phone')] }),
  ...dlg('remove-added-ticked', { ...params('several'), open: [row('Phone'), { do: 'click', target: { role: 'checkbox', label: 'Also remove Laptop' } }] }),
  ...dlg('unlock-remove', { ...params('list'), open: [row('Laptop'), 'Remove Laptop'] }),
  // failures the engine names
  ...dlg('join-wrong', params('join-wrong')),
  ...dlg('join-closed', params('join-closed')),
  ...dlg('join-error', params('join-error')),
  // C-9: not on for 30 days (a popup of its own, shown by the app, not from Settings)
  { name: 'mesh/stale-offer', tags: ['mesh', 'dialog'], ...params('stale') },
  { name: 'mesh/stale-offer#phone', tags: ['mesh', 'dialog'], ...params('stale'), viewport: PHONE, mark: 'mesh/stale-offer' },
];
