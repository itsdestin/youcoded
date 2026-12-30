// A person opens a chat another computer runs, and a tab here already shows it: that tab comes to the front. It is never a press that does nothing.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { bindMeshWatcher } from '../../src/main/mesh/watch/app-bridge';
import { RemoteChats } from '../../src/main/mesh-remote-chats';
import { AudienceFills } from '../../src/main/audience-fill';

vi.mock('electron', () => ({ app: { getPath: () => '/nowhere' }, ipcMain: {} }));
afterEach(() => bindMeshWatcher(null));

const proxyOf = (version: string) => ({
  state: 'live', version, hostDevice: 'd', chatClosed: false, said: 0, close: () => undefined,
  subscribe(l: { onOpen?: (r: unknown) => void }) { queueMicrotask(() => l.onOpen?.({ ok: true, hostSessionId: 'host-1', before: [], after: [] })); return () => undefined; },
});
function world(proxies: Array<ReturnType<typeof proxyOf>>) {
  const fronted: Array<[number, string]> = [];
  const remote = new RemoteChats({ fills: new AudienceFills(), toWindow: () => undefined, isLocalSession: () => false, defaultWindowId: () => 1,
    chatOfVersion: () => 'claude-code:c1', focusTab: (w: number, id: string) => { fronted.push([w, id]); } });
  bindMeshWatcher({ show: (p, o) => remote.show(p, o), close: (id) => remote.close(id), front: (id, w) => remote.front(id, w) });
  let n = 0;
  const shownHere = vi.fn();
  const ui = new MeshDevicesUi({ chats: async (c: string) => [{ chatId: c, mainVersion: 'v', versions: [{ version: 'v' }] }], watchChat: () => proxies[Math.min(n++, proxies.length - 1)], shownHere } as never);
  ui.chatFacts = (async (c: string) => [{ chatId: c, device: 'd', deviceOnline: true, runtime: 'claude-code' }]) as never;
  return { ui, fronted, shownHere };
}
const shown = { ok: true, sessionId: 'host-1', alreadyShown: true };

describe('opening a chat that already has a tab here', () => {
  it('answers with that tab, for the window that shows it', async () => {
    const w = world([proxyOf('v')]);
    expect(await w.ui.openChat('claude-code:c1', 1)).toEqual({ ok: true, sessionId: 'host-1' });
    expect(await w.ui.openChat('claude-code:c1', 1)).toEqual(shown);
    expect(w.fronted).toEqual([]);   // the pressing window switches to it itself
  });
  it('brings forward the other window that has the tab', async () => {
    const w = world([proxyOf('v')]);
    await w.ui.openChat('claude-code:c1', 1);
    expect(await w.ui.openChat('claude-code:c1', 2)).toEqual(shown);
    expect(w.fronted).toEqual([[1, 'host-1']]);
  });
  it('also when the second open watched the chat afresh', async () => {
    const w = world([proxyOf('v'), proxyOf('v')]);
    await w.ui.openChat('claude-code:c1', 1);
    expect(await w.ui.openChat('claude-code:c1', 1)).toEqual(shown);
  });
  it('a phone asking does not pull a window on the computer forward', async () => {
    const w = world([proxyOf('v')]);
    await w.ui.openChat('claude-code:c1', 1);
    expect(await w.ui.openChat('claude-code:c1')).toEqual(shown);
    expect(w.fronted).toEqual([]);
  });
  it('the app looking by itself moves nobody', async () => {
    const w = world([proxyOf('v')]);
    await w.ui.openChat('claude-code:c1', 1);
    expect(await w.ui.openChat('claude-code:c1', 2, undefined, undefined, true)).toEqual({ ok: false, reason: 'id-clash' });
    expect(w.fronted).toEqual([]);
  });
});
