// Both doors to the host's file channels, driven end to end: the registered `ipcMain.handle` (the computer's own
// window) and `RemoteServer.handleMessage` with a fake socket (a phone). The caller must vi.mock('electron')
// (hoisted per test file) before importing this.
import { EventEmitter } from 'node:events';
import { vi } from 'vitest';
import { registerIpcHandlers } from '../../src/main/ipc-handlers';
import { RemoteServer } from '../../src/main/remote-server';
import { registerWithRuntime } from './register-ipc';

/** One fake WS client: an EventEmitter the host can hang 'close' on, plus the frames it received. */
export function fakeClient(id = 'sock-a') {
  const frames: any[] = [];
  const ws: any = Object.assign(new EventEmitter(), {
    readyState: 1, send: (raw: string) => frames.push(JSON.parse(raw)), close: vi.fn(), ping: vi.fn(),
  });
  return { frames, ws, client: { id, ws, deviceId: 'phone-1', ip: '127.0.0.1', connectedAt: Date.now() } };
}

export function openDoors(sessions: any[] = []) {
  const sessionManager: any = Object.assign(new EventEmitter(), {
    createSession: vi.fn(), destroySession: vi.fn(), listSessions: vi.fn(() => sessions), sendInput: vi.fn(), resizeSession: vi.fn(),
  });
  const hookRelay: any = Object.assign(new EventEmitter(), { respond: vi.fn(() => true) });
  const config: any = { enabled: false, port: 9900, passwordHash: null, toSafeObject: () => ({}) };
  const server = new RemoteServer(sessionManager, hookRelay, config);
  const ipcMain: any = { handle: vi.fn(), on: vi.fn() };
  const mockWindow: any = { webContents: { send: vi.fn() }, isDestroyed: () => false };
  const skillProvider: any = {
    configStore: { getPackages: vi.fn(() => ({})) },
    install: vi.fn(), installMany: vi.fn(), ensureBundledPluginsInstalled: vi.fn(), ensureMigrated: vi.fn(),
  };
  const wiring = registerWithRuntime(registerIpcHandlers, ipcMain, sessionManager, mockWindow, skillProvider, undefined as any, hookRelay, config, server);
  const handlers = new Map<string, (...args: any[]) => any>(ipcMain.handle.mock.calls.map((c: any) => [c[0], c[1]]));

  let nextRequest = 0;
  /** Drive one channel over the phone's transport and return ITS response payload (a unique id per call). */
  async function overRemote(type: string, payload?: any, who = fakeClient()) {
    const id = `phone-1:1:${++nextRequest}`;
    await (server as any).handleMessage(who.client, JSON.stringify({ type, id, payload }));
    return who.frames.find((f) => f.type === `${type}:response` && f.id === id)?.payload;
  }
  /** The same channel over the computer's own window. */
  function overIpc(channel: string, payload?: any) {
    const h = handlers.get(channel);
    if (!h) throw new Error(`no ipcMain.handle for ${channel}`);
    return h({ sender: { id: 1, once: vi.fn() } }, payload);
  }
  return { server, overRemote, overIpc, cleanup: wiring.cleanup as () => Promise<void> };
}
