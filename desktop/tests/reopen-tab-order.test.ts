// Tabs come back in the order the list of open chats has them, however long each takes to be ready.
import { describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createWelcomeBackStore } from '../src/main/welcome-back-store';
import { reopenOpenChats } from '../src/main/reopen-open-chats';
import { arriving, sessionRegistryReducer } from '../src/renderer/state/session-registry';

const file = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'yc-order-')), 'welcome-back.json');
const launch = async (at: string) => { const s = createWelcomeBackStore(at, fs.promises); await s.startup(); return s; };

/** own A, a view, own B */
async function quit() {
  const at = file(); const s = await launch(at);
  s.track('a', 'A', 'native', false, undefined, '/work');
  s.trackView('v', 'claude-code:V', 'claude');
  s.track('b', 'B', 'native', false, undefined, '/work');
  await s.flush();
  return at;
}

const empty = { sessions: [], views: new Map(), permissionModes: new Map(), models: new Map(), started: new Set(), ended: new Map() } as any;
const shown = (infos: any[]) => infos.reduce((st, info) => sessionRegistryReducer(st, { type: 'add', arriving: [arriving(info)] }), empty).sessions.map((s: any) => s.id);

describe('the order of the tabs after a restart', () => {
  const own = (id: string, place: number) => ({ id, launchPlace: place });
  const view = (id: string, place: number) => ({ id, restored: { place } });
  const tabs = [own('A', 0), view('V', 1), own('B', 2)];

  it.each([[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]])('is the list\'s when they are ready in the order %i %i %i', (...ready) => {
    expect(shown(ready.map((i) => tabs[i]))).toEqual(['A', 'V', 'B']);
  });

  it('keeps a chat opened by hand meanwhile after them', () => {
    expect(shown([{ id: 'new' }, tabs[2], tabs[0]])).toEqual(['A', 'B', 'new']);
  });

  it('tells each chat it starts which place it has', async () => {
    const start = vi.fn(async (_opts: { resumeSessionId: string; launchPlace?: number }) => ({}));
    await reopenOpenChats(await launch(await quit()), { start, past: async () => [], showElsewhere: async () => ({}), restoreView: async () => ({ ok: true }) });
    expect(start.mock.calls.map(([o]) => [o.resumeSessionId, o.launchPlace])).toEqual([['A', 0], ['B', 2]]);
  });

  it('is still the list\'s at the launch after, when the chats were ready in another order', async () => {
    const at = await quit(); const s = await launch(at);
    await s.atLaunch();
    s.track('b2', 'B', 'native', false, undefined, '/work'); s.forget(['B']);
    s.track('a2', 'A', 'native', false, undefined, '/work'); s.forget(['A']);
    s.trackView('v', 'claude-code:V', 'claude'); s.forget(['V']);
    await s.flush();
    expect((await (await launch(at)).atLaunch()).map((e) => e.conversationId)).toEqual(['A', 'V', 'B']);
  });
});
