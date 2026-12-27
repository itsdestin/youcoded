// Chats open when the app stopped open again at the next launch, with no screen asking first.
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createWelcomeBackStore } from '../src/main/welcome-back-store';
import { reopenOpenChats } from '../src/main/reopen-open-chats';

async function run() {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'yc-reopen-')), 'welcome-back.json');
  const store = createWelcomeBackStore(file, fs.promises);
  await store.startup();
  return { file, store };
}
async function relaunch(file: string) {
  const store = createWelcomeBackStore(file, fs.promises);
  void store.startup();
  return store;
}

describe('reopening at launch', () => {
  it('starts each chat that was open, in its folder, with its Skip permissions, and only once', async () => {
    const first = await run();
    first.store.track('t1', 'c1', 'claude', true, undefined, '/work/a');
    first.store.track('t2', 'c2', 'native', false, undefined, '/work/b');
    first.store.track('t3', 'c3', 'native', false, undefined, '/work/c');
    first.store.untrack('t3'); // closed on purpose
    await first.store.flush();

    const store = await relaunch(first.file);
    const start = vi.fn(async (_o: any) => ({}));
    await reopenOpenChats(store, start);
    expect(start.mock.calls.map(([o]) => [o.resumeSessionId, o.provider, o.cwd, o.skipPermissions]).sort())
      .toEqual([['c1', 'claude', '/work/a', true], ['c2', 'native', '/work/b', false]]);
    expect(await store.atLaunch()).toEqual([]);
  });

  it('tries a chat that cannot start once, and the others still start', async () => {
    const first = await run();
    first.store.track('t1', 'broken', 'native', false, undefined, '/work/a');
    first.store.track('t2', 'fine', 'native', false, undefined, '/work/a');
    first.store.track('t3', 'nofolder', 'claude');
    await first.store.flush();

    const store = await relaunch(first.file);
    const start = vi.fn(async (o: any) => { if (o.resumeSessionId === 'broken') throw new Error('not now'); });
    await reopenOpenChats(store, start);
    expect(start.mock.calls.map(([o]) => o.resumeSessionId).sort()).toEqual(['broken', 'fine']);
    expect(await store.atLaunch()).toEqual([]);
  });
});
