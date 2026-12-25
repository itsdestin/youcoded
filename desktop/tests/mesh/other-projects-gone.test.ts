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
