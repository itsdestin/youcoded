// A view tab put back at launch: a view and nothing else, under its old id, with what is stored here when the other computer is off.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { bindMeshWatcher } from '../../src/main/mesh/watch/app-bridge';
import { RemoteChats } from '../../src/main/mesh-remote-chats';
import { noteMeshStarting, restoreViewWhenLoaded, setActiveMeshUi } from '../../src/main/mesh/active';
import { AudienceFills } from '../../src/main/audience-fill';
import { IPC } from '../../src/shared/types';

vi.mock('electron', () => ({ app: { getPath: () => '/nowhere' }, ipcMain: {} }));
afterEach(() => bindMeshWatcher(null));

type Sub = { onOpen?: (r: unknown) => void; onState?: (s: string) => void };
function proxyIn(state: string, hostSessionId = 'host-now') {
  const subs = new Set<Sub>();
  const p = {
    state, version: 'v', hostDevice: 'd', chatClosed: false, said: 0, close: vi.fn(),
    subscribe(l: Sub) { subs.add(l); if (p.state === 'live') queueMicrotask(() => p.fill()); return () => { subs.delete(l); }; },
    fill() { p.state = 'live'; for (const l of [...subs]) l.onOpen?.({ ok: true, hostSessionId, hostInstance: 'open-1', before: [], after: [], headSeq: 0 }); },
  };
  return p;
}
const PAGE = { events: [{ type: 'user-message', sessionId: 'old-tab' }], cursor: null, hasMore: false };
function world(proxy: ReturnType<typeof proxyIn>, fact: Record<string, unknown> = {}) {
  const sent: Array<[string, unknown[]]> = []; const views: unknown[][] = []; const gone: string[] = [];
  const remote = new RemoteChats({ fills: new AudienceFills(), toWindow: (_w, channel, args) => { sent.push([channel, args]); }, isLocalSession: () => false, defaultWindowId: () => 1,
    chatOfVersion: () => 'claude-code:c1', viewOpened: (...a: unknown[]) => { views.push(a); }, viewClosed: (id: string) => { gone.push(id); } });
  bindMeshWatcher({ show: (p, o) => remote.show(p, o), close: (id) => remote.close(id) });
  const watchChat = vi.fn(() => proxy);
  const ui = new MeshDevicesUi({ chats: async (c: string) => [{ chatId: c, mainVersion: 'v', versions: [{ version: 'v' }] }], watchChat, shownHere: () => undefined } as never);
  ui.chatFacts = (async () => [{ chatId: 'claude-code:c1', device: 'd', deviceOnline: proxy.state === 'live', runtime: 'claude-code', title: 'T', ...fact }]) as never;
  ui.storedPage = vi.fn(async () => PAGE) as never;
  const created = () => sent.filter(([c]) => c === IPC.SESSION_CREATED).map(([, a]) => a[0] as Record<string, unknown>);
  return { ui, remote, watchChat, sent, views, gone, created };
}

describe('putting a view tab back', () => {
  it('is kept, not forgotten, while this computer cannot say whether the chat exists', async () => {
    const w = world(proxyIn('live')); w.ui.chatFacts = (async () => null) as never;
    expect(await w.ui.restoreView('claude-code:c1', 'old-tab', 0)).toEqual({ ok: false, reason: 'not-available' });
  });
  it('restored while the other computer is off, it still knows which open it is, so closing it reaches the chat', async () => {
    const w = world(proxyIn('host-offline'));
    await w.ui.restoreView('claude-code:c1', 'old-tab', 0, 'open-1');
    expect(w.remote.instanceOf('old-tab')).toBe('open-1');
    expect(w.views[0]).toEqual(['old-tab', 'claude-code:c1', 'claude', 'open-1']);
  });
  it('shows it as a view, marked with its old place, and asks the other computer to start nothing', async () => {
    const w = world(proxyIn('live'));
    expect(await w.ui.restoreView('claude-code:c1', 'old-tab', 2)).toEqual({ ok: true, sessionId: 'host-now' });
    expect(w.watchChat).toHaveBeenCalledWith('d', 'v', false);
    expect(w.created()).toMatchObject([{ id: 'host-now', restored: { place: 2 } }]);
    expect(w.views[0]).toEqual(['host-now', 'claude-code:c1', 'claude', 'open-1']);
    w.remote.close('host-now');
    expect(w.gone).toEqual(['host-now']);
  });
  it('the other computer off: the tab is back under its old id with what is stored here, and the offline state', async () => {
    const proxy = proxyIn('host-offline');
    const w = world(proxy);
    expect(await w.ui.restoreView('claude-code:c1', 'old-tab', 0)).toEqual({ ok: true, sessionId: 'old-tab' });
    expect(w.created()).toMatchObject([{ id: 'old-tab' }]);
    expect(w.remote.open('old-tab', 1)).toMatchObject({ ok: true, resume: 'page', page: PAGE });
    expect(w.remote.stateOf('old-tab')).toMatchObject({ state: 'host-offline', chatId: 'claude-code:c1' });
    expect(proxy.close).not.toHaveBeenCalled();   // it is still listening for that computer
    expect(w.views[0]?.slice(0, 2)).toEqual(['old-tab', 'claude-code:c1']);
    proxy.fill();   // the computer is back, running the chat under an id of its own
    expect(w.remote.open('old-tab', 1)).toMatchObject({ ok: true, hostSessionId: 'old-tab' });
  });
  it.each([
    ['deleted', {}, 'no-such-chat'],
    ['marked complete', { flags: { complete: true } }, 'closed'],
    ['run by this computer now', { isThisDevice: true }, 'runs-here'],
  ])('a chat %s does not come back', async (_n, fact, reason) => {
    const w = world(proxyIn('live'), fact);
    if (reason === 'no-such-chat') w.ui.chatFacts = (async () => []) as never;
    expect(await w.ui.restoreView('claude-code:c1', 'old-tab', 0)).toEqual({ ok: false, reason });
    expect(w.created()).toEqual([]); expect(w.watchChat).not.toHaveBeenCalled();
  });
  it('a chat closed on the other computer while this one was off does not come back', async () => {
    const proxy = proxyIn('not-hosted'); proxy.chatClosed = true;
    const w = world(proxy);
    expect(await w.ui.restoreView('claude-code:c1', 'old-tab', 0)).toEqual({ ok: false, reason: 'closed' });
    expect(w.created()).toEqual([]);
  });
});

describe('at launch', () => {
  it('waits for the Mesh to finish loading before the view is put back', async () => {
    let loaded: () => void = () => undefined;
    noteMeshStarting(new Promise<void>((res) => { loaded = res; }));
    const restoreView = vi.fn(async () => ({ ok: true as const, sessionId: 't' }));
    const answer = restoreViewWhenLoaded('claude-code:c1', 't', 1, 'open-1');
    await new Promise((res) => setImmediate(res));
    setActiveMeshUi({ restoreView } as never); loaded();
    expect(await answer).toEqual({ ok: true, sessionId: 't' });
    expect(restoreView).toHaveBeenCalledWith('claude-code:c1', 't', 1, 'open-1');
    setActiveMeshUi(null);
  });
});
