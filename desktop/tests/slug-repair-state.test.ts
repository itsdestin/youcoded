// The held-fork list must survive an interrupted save: losing it lets a sync copy overwrite a fork.
import { it, expect, vi, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { heldForkIds, writeState } from '../src/main/conversations/slug-repair-state';

let dir = '';
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });

it('a save that fails part-way leaves the old state whole', () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-slugstate-'));
  const file = path.join(dir, 'state.json');
  writeState({ v: 1, deferred: {}, surfacedForks: [{ id: 'held', paths: [] }] }, file);
  vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('disk full'); });
  expect(() => writeState({ v: 1, deferred: {}, surfacedForks: [] }, file)).toThrow('disk full');
  expect(heldForkIds(file)).toEqual(new Set(['held']));
  expect(fs.readdirSync(dir)).toEqual(['state.json']);
});
