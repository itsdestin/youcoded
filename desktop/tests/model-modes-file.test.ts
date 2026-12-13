// The fast-mode / effort file (~/.claude/youcoded-model-modes.json): overlapping saves must all land.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { modesChannels } from '../src/main/ipc/modes';
import { IPC } from '../src/shared/backend-contract';

const get = () => (modesChannels.find((c) => c.name === IPC.MODES_GET) as any).handler(undefined, {});
const set = (p: unknown) => (modesChannels.find((c) => c.name === IPC.MODES_SET) as any).handler(p, {});

let home = '';
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'modes-file-'));
  vi.spyOn(os, 'homedir').mockReturnValue(home);
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

describe('overlapping model-mode saves', () => {
  it('keeps every change when the fast toggle and the effort picker save at once', async () => {
    await Promise.all([set({ fast: true }), set({ effort: 'high' })]);
    expect(await get()).toEqual({ fast: true, effort: 'high' });
  });

  it('leaves no temp file behind', async () => {
    await set({ fast: true });
    expect(fs.readdirSync(path.join(home, '.claude'))).toEqual(['youcoded-model-modes.json']);
  });
});
