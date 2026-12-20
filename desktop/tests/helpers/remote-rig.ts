// Shared rig for the remote-access server tests: a phone's socket, a server with fake neighbours, and a
// "send one message, collect what came back" driver. The caller's file owns the vi.mock calls (ws, http, ...);
// the server is imported lazily here so those mocks apply.
import { EventEmitter } from 'events';
import { vi } from 'vitest';

/** A phone's socket as the server sees it: records every frame and every close. */
export class FakeSocket extends EventEmitter {
  frames: any[] = [];
  closes: Array<{ code: number; reason: string }> = [];
  readyState = 1;
  bufferedAmount = 0;
  send(raw: string) { this.frames.push(JSON.parse(raw)); }
  // WHY it emits 'close': a real socket does, and the server's cleanup hangs off that event.
  close(code = 1000, reason = '') { this.closes.push({ code, reason }); this.readyState = 3; this.emit('close', code, Buffer.from(reason)); }
  ping() {}
  get closed() { return this.closes[0] ?? null; }
  last() { return this.frames[this.frames.length - 1]; }
  types() { return this.frames.map((f) => f.type); }
  ofType(type: string) { return this.frames.filter((f) => f.type === type); }
}

export const settleTick = () => new Promise<void>((r) => setImmediate(r));

/** A RemoteServer wired to fakes. `config` overrides the host settings; `opts` is the server's own options argument. */
export async function newServer(over: { config?: Record<string, unknown>; sessions?: Record<string, unknown>; opts?: Record<string, unknown> } = {}) {
  const { RemoteServer } = await import('../../src/main/remote-server');
  const sessionManager = Object.assign(new EventEmitter(), {
    listSessions: () => [], getAllSessions: () => [], createSession: vi.fn(() => ({ id: '1', name: 'x', cwd: '/tmp', status: 'active' })),
    destroySession: () => true, sendInput: () => {}, resizeSession: () => {}, ...over.sessions,
  });
  const hookRelay = Object.assign(new EventEmitter(), { respond: () => true });
  const config = {
    enabled: true, port: 9900, passwordHash: '$2b$10$hash', keepAwakeHours: 0, toSafeObject: () => ({}), markPaired: () => {},
    verifyPassword: async (p: string) => p === 'correct-horse', ...over.config,
  };
  const server: any = new RemoteServer(sessionManager as never, hookRelay as never, config as never, undefined, over.opts as never);
  made.push(server);
  return { server, sessionManager, hookRelay, config };
}

const made: any[] = [];
/**
 * WHY: the device store saves in the background (temp file + rename), so a sign-in near the end of a test can still be
 * writing when the test's folder is removed (ENOTEMPTY on CI). Await this in afterEach, before removing the folder.
 */
export async function flushServers(): Promise<void> {
  for (const s of made.splice(0)) await s.flushPairedDevices().catch(() => {}); // benign: a failed final save is not what these tests check
}

/** Hand the server a (partial) YouCoded-runtime fake, the way main.ts's accessor does. */
export function giveRuntime(server: any, runtime: unknown): void { server.getNativeRuntime = () => runtime; }

/** Send one message as a connected phone and return every frame the phone was sent. `who` adds fields to the client record. */
export async function drive(server: any, msg: unknown, who: Record<string, unknown> = {}): Promise<any[]> {
  const ws = new FakeSocket();
  await server.handleMessage({ ws, ...who }, JSON.stringify(msg));
  return ws.frames;
}

/** One connection run through the real auth handshake; resolves once the server has answered (or refused). */
export async function handshake(server: any, auth: Record<string, unknown>, address = '127.0.0.1'): Promise<FakeSocket> {
  const ws = new FakeSocket();
  server.handleConnection(ws, { socket: { remoteAddress: address } });
  ws.emit('message', JSON.stringify({ type: 'auth', ...auth }));
  // A sign-in always ends in a frame or a close; either is the signal.
  await vi.waitFor(() => { if (ws.frames.length === 0 && ws.closes.length === 0) throw new Error('no answer yet'); });
  return ws;
}

/** A connected phone added straight to the server (past sign-in). */
export function addPhone(server: any, deviceId: string, opts: Record<string, unknown> = {}) {
  const ws = new FakeSocket();
  server.addClient(ws, deviceId, '100.64.0.2', opts);
  return { ws, client: [...server.clients].find((c: any) => c.ws === ws) };
}
