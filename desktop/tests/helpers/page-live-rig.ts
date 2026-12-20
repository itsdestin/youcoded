// Shared stand-ins for the page live-connection tests (live socket and camera video): a device
// connection the way a manifest writes it, the approved access answer, a scripted fake socket, and
// a real `ws` server that plays the device on a real wire.
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import WebSocket, { WebSocketServer } from 'ws';
import { parseConnections } from '../../src/main/pages/page-connections';
import type { DeviceSocketAccess } from '../../src/main/pages/page-socket';
import type { LiveWsLike } from '../../src/main/pages/page-live-socket';
import type { PageConnection } from '../../src/shared/pages-types';

// A made-up token, built from pieces so no secret scanner mistakes it for a real one.
export const KEY = ['ha', 'long', 'lived', 'token', 'value'].join('-');
export const URL_HA = 'http://192.168.4.54:8123/api/websocket';
const HELLO = '{"type":"auth","access_token":"{{key}}"}';
const SEND = '{"id":1,"type":"camera/webrtc/offer","entity_id":{{target}},"offer":{{offer}}}';

export type Dev = Extract<PageConnection, { kind: 'device' }>;

/** A Home Assistant connection as the manifest parser reads it. `video: null` leaves the camera profile out. */
export function device(over: Record<string, unknown> = {}, video: Record<string, unknown> | null = null): Dev {
  const [c] = parseConnections([{
    id: 'ha', kind: 'device', service: 'Home Assistant', address: '192.168.4.54:8123', access: 'full',
    socketHello: HELLO, socketReady: 'auth_ok', socketAuthFailed: 'auth_invalid', socketDeny: ['config/core'],
    ...(video === null ? {} : { videoProfile: { targetPrefix: 'camera.', send: SEND, answer: 'event.answer', candidate: 'event.candidate', failed: 'event.message', ...video } }),
    ...over,
  }]);
  return c as Dev;
}

export const okAccess = (conn: Dev = device()): DeviceSocketAccess => ({
  ok: true, connection: conn, httpUrl: new URL(URL_HA),
  credential: { in: 'header', param: 'authorization', value: `Bearer ${KEY}`, secret: KEY },
  secrets: [`Bearer ${KEY}`, KEY], hello: conn.socketHello,
});

export const refused = (reason: 'not-approved' | 'network' = 'not-approved', message = 'no'): DeviceSocketAccess => ({ ok: false, refusal: { ok: false, reason, message } });

/** A scripted socket: the test says what the device does. */
export class FakeWs extends EventEmitter {
  sent: string[] = [];
  terminated = false;
  send(d: string) { this.sent.push(d); }
  terminate() { this.terminated = true; }
  accept() { this.emit('open'); }
  say(obj: unknown) { this.emit('message', Buffer.from(typeof obj === 'string' ? obj : JSON.stringify(obj)), false); }
  drop(code = 1006) { this.emit('close', code); }
}

/** A `connect` that hands out FakeWs sockets and remembers them. */
export function fakeConnect() {
  const wss: FakeWs[] = [];
  return { wss, connect: () => { const w = new FakeWs(); wss.push(w); return w as unknown as LiveWsLike; } };
}

/** A real `ws` server on a free local port playing the device; `connect` points the module's client at it. */
export async function startDevice(onConnection: (ws: WebSocket) => void = () => {}) {
  const received: string[] = [];
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((r) => server.once('listening', () => r()));
  const port = (server.address() as AddressInfo).port;
  server.on('connection', (ws) => { ws.on('message', (raw) => received.push(raw.toString())); onConnection(ws); });
  return {
    received, server,
    connect: (url: string, headers: Record<string, string>): LiveWsLike =>
      new WebSocket(`ws://127.0.0.1:${port}${new URL(url).pathname}`, { headers, followRedirects: false, maxPayload: 1_000_000 }) as unknown as LiveWsLike,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
