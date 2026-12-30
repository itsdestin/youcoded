// "Chats open at quit reopen next launch" includes a tab that only shows a chat another computer runs: it comes back as a view, from the same list, and
// nothing is started here.
import { describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createWelcomeBackStore } from '../src/main/welcome-back-store';
import { reopenOpenChats, type ReopenDeps } from '../src/main/reopen-open-chats';

const file = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'yc-views-')), 'welcome-back.json');
const launch = async (at: string) => { const s = createWelcomeBackStore(at, fs.promises); await s.startup(); return s; };
const deps = (over: Partial<ReopenDeps> = {}): ReopenDeps => ({ start: vi.fn(async () => ({})), past: async () => [], showElsewhere: async () => ({}), restoreView: vi.fn(async () => ({ ok: true })), ...over });

async function quitWith(...views: string[]) {
  const at = file(); const s = await launch(at);
  s.track('local', 'mine', 'native', false, undefined, '/work/a');
  for (const id of views) s.trackView(`tab-${id}`, `claude-code:${id}`, 'claude', `open-${id}`);
  await s.flush();
  return at;
}

describe('a view tab open at quit', () => {
  it('comes back as a view, in its place, and never starts anything here', async () => {
    const at = await quitWith('a', 'b');
    const store = await launch(at); const d = deps();
    await reopenOpenChats(store, d);
    expect(vi.mocked(d.start).mock.calls.map(([o]) => o.resumeSessionId)).toEqual(['mine']);
    await vi.waitFor(() => expect(d.restoreView).toHaveBeenCalledTimes(2));
    expect(vi.mocked(d.restoreView!).mock.calls).toEqual([['claude-code:a', 'tab-a', 1, 'open-a'], ['claude-code:b', 'tab-b', 2, 'open-b']]);
  });
  it('is not waited for: a computer that answers slowly holds up no other chat', async () => {
    const store = await launch(await quitWith('a'));
    await expect(reopenOpenChats(store, deps({ restoreView: () => new Promise(() => undefined) }))).resolves.toEqual([]);
  });
  it.each(['no-such-chat', 'closed', 'runs-here'])('is forgotten when the answer is %s', async (reason) => {
    const at = await quitWith('a'); const store = await launch(at);
    await reopenOpenChats(store, deps({ restoreView: async () => ({ ok: false, reason }) }));
    await vi.waitFor(async () => expect((await store.atLaunch()).map((e) => e.conversationId)).not.toContain('a'));
  });
  it('is kept for the next launch when it could not be shown yet', async () => {
    const at = await quitWith('a'); const store = await launch(at); const restoreView = vi.fn(async () => ({ ok: false, reason: 'copy-not-here-yet' }));
    await reopenOpenChats(store, deps({ restoreView }));
    await vi.waitFor(() => expect(restoreView).toHaveBeenCalled());
    await store.flush();
    expect((await (await launch(at)).atLaunch()).map((e) => e.view?.tab)).toContain('tab-a');
  });
  it('closed on purpose does not come back', async () => {
    const at = await quitWith('a', 'b'); const s = await launch(at);
    s.trackView('tab-a', 'claude-code:a', 'claude');
    s.closed('tab-a'); s.untrackView('tab-a');
    s.forgetInstance('open-b');
    await s.flush();
    expect((await (await launch(at)).atLaunch()).map((e) => e.conversationId)).toEqual(['mine']);
  });
  it('ending a view never drops a chat this computer runs under the same id', async () => {
    const at = file(); const s = await launch(at);
    s.track('same', 'same', 'native'); s.trackView('same', 'assistant:same', 'native'); s.untrackView('same');
    await s.flush();
    expect((await (await launch(at)).atLaunch()).map((e) => [e.conversationId, !!e.view])).toEqual([['same', false]]);
  });
  it('is skipped by an older version, which reads only entries naming a conversation to resume', async () => {
    const at = await quitWith('a');
    const saved = JSON.parse(fs.readFileSync(at, 'utf8'));
    const all = [...saved.offer, ...Object.values(saved.open)] as Array<{ conversationId?: string }>;
    expect(all.filter((e) => typeof e.conversationId === 'string').map((e) => e.conversationId)).toEqual(['mine']);
    expect(all).toHaveLength(2);
  });
});
