// The computer asks the page before closing over running chats, once. A screen that starts listening after the
// question was sent (the crash screen) must still receive it, or the window's X does nothing.
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { IPC } from '../src/shared/backend-contract';

const h = vi.hoisted(() => ({ exposed: {} as any, listeners: new Map<string, Array<(...a: any[]) => void>>() }));
vi.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: (name: string, api: unknown) => { h.exposed[name] = api; } },
  ipcRenderer: {
    on: (c: string, l: (...a: any[]) => void) => { h.listeners.set(c, [...(h.listeners.get(c) ?? []), l]); },
    off: () => {},
    removeListener: (c: string, l: (...a: any[]) => void) => { h.listeners.set(c, (h.listeners.get(c) ?? []).filter((x) => x !== l)); },
    invoke: vi.fn(async () => undefined),
    send: () => {},
    sendSync: () => undefined,
  },
  webUtils: { getPathForFile: () => '' },
}));

const push = (channel: string, payload: unknown) => { for (const l of h.listeners.get(channel) ?? []) l({}, payload); };
const win = () => h.exposed.claude.window;
const late = async () => {
  const cb = vi.fn();
  const off = win().onCloseRequest(cb);
  await Promise.resolve();
  off();
  return cb;
};

beforeAll(async () => { vi.stubGlobal('location', { protocol: 'file:', href: 'file:///index.html' }); await import('../src/main/preload'); });

describe('a close question already asked', () => {
  const ask = { requestId: 'r1', sessions: 2 };
  it('reaches a screen that starts listening afterwards', async () => {
    push(IPC.WINDOW_CLOSE_REQUEST, ask);
    expect(await late()).toHaveBeenCalledWith(ask);
  });
  it('is gone once answered', async () => {
    push(IPC.WINDOW_CLOSE_REQUEST, ask);
    await win().answerClose({ requestId: 'r1', close: false });
    expect(await late()).not.toHaveBeenCalled();
  });
  it('is gone once a quit withdraws it', async () => {
    push(IPC.WINDOW_CLOSE_REQUEST, ask);
    push(IPC.WINDOW_CLOSE_REQUEST_CANCELLED, { requestId: 'r1' });
    expect(await late()).not.toHaveBeenCalled();
  });
});
