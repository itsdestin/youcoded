// A listed project that was synced to a folder this device no longer has names that folder, so the screens can show one row for the two.
import { describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { OtherProjects } from '../../src/main/mesh/other-projects';

describe('a project whose folder is gone here', () => {
  it('carries that folder; any other project carries none', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gone-'));
    const list = new OtherProjects({
      file: path.join(dir, 'other.json'), members: () => [{ id: 'aa', name: 'Laptop' }], online: async () => ['aa'], size: async () => null, hidden: async () => false,
      list: async () => [{ id: 't', name: 'Tax', folder: '/x/Tax' }, { id: 'u', name: 'Other', folder: '/x/Other' }] as any,
      goneFrom: async (id) => (id === 't' ? '/here/Tax' : null),
    });
    const rows = await list.list();
    expect(rows.map((r) => r.here)).toEqual([undefined, '/here/Tax']);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('whether a device has sync on for a project', () => {
  it('goes by that device’s own list, and follows it when sync is turned on or off there', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'has-'));
    let listed: Array<{ id: string; name: string; folder: string }> = [{ id: 'other', name: 'Other', folder: '/x/Other' }];
    let now = 0; let on = true;
    const list = new OtherProjects({
      file: path.join(dir, 'other.json'), members: () => [{ id: 'win', name: 'PC' }], online: async () => (on ? ['win'] : []), size: async () => null, hidden: async () => false,
      list: async () => listed as any,
    }, () => now);
    expect(await list.anyHas('notes', ['win'])).toBe(false);
    listed = [{ id: 'notes', name: 'Notes', folder: '/x/Notes' }]; now += 61_000;
    expect(await list.anyHas('notes', ['win'])).toBe(true);
    // off: what it last said stands
    on = false; listed = []; now += 61_000;
    expect(await list.anyHas('notes', ['win'])).toBe(true);
    on = true;
    expect(await list.anyHas('notes', ['win'])).toBe(false);
    expect(await list.anyHas('notes', [])).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
