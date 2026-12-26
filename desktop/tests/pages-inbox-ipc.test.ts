// What the pages:inbox channel may do on the main process: a page can ask as often as it likes.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IPC } from '../src/shared/backend-contract';
import { findChannel } from '../src/main/ipc/channel-table';

let home: string;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'pages-inbox-ipc-'));
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(home, { recursive: true, force: true }); });

describe('pages:inbox', () => {
  it('reads and writes no file while holding up the main process', async () => {
    const read = vi.spyOn(fs, 'readFileSync');
    await findChannel(IPC.PAGES_INBOX)!.handler({ id: 'personal:x' }, { door: 'desktop', runtime: null, broadcast: () => {} } as never);
    expect(read.mock.calls.filter((c) => String(c[0]).includes('youcoded-folders'))).toEqual([]);
    expect(fs.existsSync(path.join(home, '.claude', 'youcoded-folders.json'))).toBe(false);
  });
});
