// Chats open when the app stopped open again at the next launch, with no screen asking first.
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createWelcomeBackStore } from '../src/main/welcome-back-store';
import { reopenOpenChats, type ReopenDeps } from '../src/main/reopen-open-chats';

const deps = (start: ReopenDeps['start'], over: Partial<ReopenDeps> = {}): ReopenDeps => ({ start, past: async () => [], showElsewhere: async () => {}, ...over });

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
    await reopenOpenChats(store, deps(start));
    expect(start.mock.calls.map(([o]) => [o.resumeSessionId, o.provider, o.cwd, o.skipPermissions]).sort())
      .toEqual([['c1', 'claude', '/work/a', true], ['c2', 'native', '/work/b', false]]);
    expect(await store.atLaunch()).toEqual([]);
  });

  it('keeps a chat that could not start for the next launch, until the person closes it', async () => {
    const first = await run();
    first.store.track('t1', 'broken', 'native', false, undefined, '/work/a');
    first.store.track('t2', 'fine', 'native', false, undefined, '/work/a');
    first.store.track('t3', 'nofolder', 'claude');
    await first.store.flush();

    const store = await relaunch(first.file);
    const start = vi.fn(async (o: any) => { if (o.resumeSessionId === 'broken') throw new Error('not now'); });
    await reopenOpenChats(store, deps(start));
    expect(start.mock.calls.map(([o]) => o.resumeSessionId).sort()).toEqual(['broken', 'fine']);
    expect((await store.atLaunch()).map((e) => e.conversationId).sort()).toEqual(['broken', 'nofolder']);

    store.track('t9', 'broken', 'native'); // opened by hand from Resume
    store.closed('t9');
    expect((await store.atLaunch()).map((e) => e.conversationId)).toEqual(['nofolder']);
  });

  it('of three chats whose middle one’s model is gone, starts the other two without waiting and names the middle one with its place', async () => {
    const first = await run();
    first.store.track('t1', 'c1', 'native', false, undefined, '/work/a');
    first.store.track('t2', 'c2', 'native', false, undefined, '/work/a');
    first.store.track('t3', 'c3', 'native', false, undefined, '/work/a');
    await first.store.flush();
    const store = await relaunch(first.file);
    const started: string[] = [];
    let fail!: (e: Error) => void;
    const done = reopenOpenChats(store, deps(async (o) => {
      if (o.resumeSessionId === 'c2') return new Promise((_r, reject) => { fail = reject; });
      started.push(o.resumeSessionId);
    }, { past: async () => [{ sessionId: 'c2', name: 'Middle', projectPath: '/work/a', projectSlug: '-work-a' }] }));
    await vi.waitFor(() => expect(started).toEqual(['c1', 'c3']));
    fail(new Error('model gone'));
    expect(await done).toEqual([{ id: 'c2', skipPermissions: false, provider: 'native', name: 'Middle', cwd: '/work/a', projectSlug: '-work-a', place: 1, error: 'model gone' }]);
  });

  it('finds the folder and the name of a chat saved without a folder', async () => {
    const first = await run();
    first.store.track('t1', 'c1', 'claude');
    await first.store.flush();
    const store = await relaunch(first.file);
    const start = vi.fn(async (_o: any) => ({}));
    await reopenOpenChats(store, deps(start, { past: async () => [{ sessionId: 'c1', name: 'My chat', projectPath: '/work/found' }] }));
    expect(start.mock.calls[0][0]).toMatchObject({ cwd: '/work/found', name: 'My chat' });
    expect(await store.atLaunch()).toEqual([]);
  });

  it('shows a chat that now runs on another device, and keeps it for the next launch', async () => {
    const first = await run();
    first.store.track('t1', 'c1', 'native', false, undefined, '/work/a');
    await first.store.flush();
    const store = await relaunch(first.file);
    const showElsewhere = vi.fn(async () => {});
    await reopenOpenChats(store, deps(async () => { throw new Error('mesh-chat-elsewhere:assistant:c1'); }, { showElsewhere }));
    expect(showElsewhere).toHaveBeenCalledWith('assistant:c1');
    expect((await store.atLaunch()).map((e) => e.conversationId)).toEqual(['c1']);
  });
});
