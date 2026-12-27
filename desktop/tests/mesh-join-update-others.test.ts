// @vitest-environment jsdom
// The one-time "also update YouCoded on ..." message.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { tellToUpdateOthers } from '../src/renderer/components/mesh/update-others';
import { APP_NOTICE_EVENT } from '../src/renderer/utils/announce';

const day = 24 * 3600_000;
const device = (name: string, ageDays: number, self = false) => ({ id: name, name, platform: 'linux', lastSeen: Date.now() - ageDays * day, updatedAt: 0, schemaVersion: 1, self });
const rig = (devices: ReturnType<typeof device>[], paired: string[] = []) => {
  (window as any).claude = { mesh: { state: async () => ({ on: true, devices: paired.map((name) => ({ name })) }) }, syncSpaces: { listDevices: async () => devices } };
};
let shown: string[] = [];
const text = () => shown.join('\n');
window.addEventListener(APP_NOTICE_EVENT, (e) => { shown.push((e as CustomEvent).detail.message); });

beforeEach(() => {
  shown = [];
  const kept = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => { kept.set(k, v); } });
});

describe('the message about devices still to update', () => {
  it('names the others seen in the last 60 days that are not paired, once', async () => {
    rig([device('Here', 0, true), device('Laptop', 1), device('Phone', 2), device('Old', 90), device('Desk', 3)], ['desk']);
    await tellToUpdateOthers();
    expect(text()).toContain('Also update YouCoded on Laptop and Phone. Chats and files sync again once they are updated and paired.');
    shown = [];
    await tellToUpdateOthers();
    expect(text()).not.toContain('Also update');
  });
  it('says nothing to someone with one device, or when every other one is paired', async () => {
    rig([device('Here', 0, true)]);
    await tellToUpdateOthers();
    rig([device('Here', 0, true), device('Laptop', 1)], ['Laptop']);
    await tellToUpdateOthers();
    expect(text()).not.toContain('Also update');
  });
});
