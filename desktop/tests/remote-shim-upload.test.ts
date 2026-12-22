// @vitest-environment jsdom
// A file attached from a phone on a slow connection: the upload is one large frame that takes minutes. The
// page must not give up on it, drop the connection under it, or fail without a word.
import { describe, it, expect, vi, afterEach, beforeAll, afterAll } from 'vitest';

class FakeWebSocket {
  static instances: FakeWebSocket[] = [];
  static OPEN = 1;
  static CONNECTING = 0;
  readyState = FakeWebSocket.CONNECTING;
  binaryType = 'blob';
  /** Bytes handed to the socket and not yet on the network. */
  bufferedAmount = 0;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: ((e: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(public url: string) { FakeWebSocket.instances.push(this); }
  send(data: string) { this.sent.push(data); }
  close() { this.readyState = 3; }
  open() { this.readyState = FakeWebSocket.OPEN; this.onopen?.(); }
  receive(msg: any) { this.onmessage?.({ data: JSON.stringify(msg) }); }
  frames(): any[] { return this.sent.map((s) => JSON.parse(s)); }
}

const realWebSocket = (globalThis as any).WebSocket;
beforeAll(() => { (globalThis as any).WebSocket = FakeWebSocket; });
afterAll(() => { (globalThis as any).WebSocket = realWebSocket; });
afterEach(() => { vi.clearAllTimers(); vi.useRealTimers(); });
const store: Record<string, string> = {};
Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: {
  getItem: (k: string) => store[k] ?? null,
  setItem: (k: string, v: string) => { store[k] = v; },
  removeItem: (k: string) => { delete store[k]; },
} });

async function signedIn() {
  vi.resetModules();
  FakeWebSocket.instances = [];
  delete (window as any).claude;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  const shim = await import('../src/renderer/remote-shim');
  shim.installShim();
  localStorage.setItem('youcoded-remote-token', 'dev-1:secret');
  const p = shim.connect('dev-1:secret', true);
  const ws = FakeWebSocket.instances[0];
  ws.open();
  ws.receive({ type: 'auth:ok', deviceId: 'dev-1', platform: 'desktop' });
  await p;
  const notices: string[] = [];
  window.addEventListener('youcoded:notice', (e: any) => notices.push(e.detail.message));
  return { shim, ws, notices };
}

async function attach(ws: FakeWebSocket) {
  // Big enough that its own time limit is longer than the four minutes below.
  const file = new File([new Uint8Array(6 * 1024 * 1024)], 'holiday.jpg', { type: 'image/jpeg' });
  const result = (window as any).claude.dialog.saveClipboardImage(file) as Promise<string | undefined>;
  await vi.waitFor(() => expect(ws.frames().some((f) => f.type === 'file:upload')).toBe(true));
  return { result, req: ws.frames().find((f) => f.type === 'file:upload') };
}

describe('uploading a file over a slow connection', () => {
  it('keeps the connection and the upload while the bytes are still going out', async () => {
    const { ws, notices } = await signedIn();
    const { result, req } = await attach(ws);
    ws.bufferedAmount = 4_000_000;
    // Four minutes of draining, no word from the computer (the heartbeat's question waits behind the file).
    for (let i = 0; i < 48; i++) {
      await vi.advanceTimersByTimeAsync(5_000);
      ws.bufferedAmount -= 80_000;
    }
    expect(FakeWebSocket.instances).toHaveLength(1);
    ws.receive({ type: 'file:upload:response', id: req.id, payload: { path: '/tmp/u/holiday.jpg' } });
    await expect(result).resolves.toBe('/tmp/u/holiday.jpg');
    expect(notices).toEqual([]);
  });

  it('still replaces a connection that stopped taking bytes', async () => {
    const { ws } = await signedIn();
    const { result } = await attach(ws);
    ws.bufferedAmount = 4_000_000;   // never moves
    await vi.advanceTimersByTimeAsync(3 * 60_000);
    expect(FakeWebSocket.instances.length).toBeGreaterThan(1);
    await expect(result).resolves.toBeUndefined();
  });

  it('says which file was not attached when the upload fails', async () => {
    const { ws, notices } = await signedIn();
    const { result } = await attach(ws);
    ws.onclose?.({ code: 1006, reason: '' });
    await expect(result).resolves.toBeUndefined();
    expect(notices).toEqual(['holiday.jpg wasn’t attached. Try again.']);
  });

  it('gives up on a file that could not even be sent, instead of waiting out the long upload time', async () => {
    const { ws, notices } = await signedIn();
    ws.readyState = 3;
    ws.onclose?.({ code: 1006, reason: '' });
    const file = new File([new Uint8Array(8)], 'a.png', { type: 'image/png' });
    const result = (window as any).claude.dialog.saveClipboardImage(file) as Promise<string | undefined>;
    await vi.waitFor(() => expect(FakeWebSocket.instances.length).toBeGreaterThan(0));
    for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(2_000);
    await expect(result).resolves.toBeUndefined();
    expect(notices).toEqual(['a.png wasn’t attached. Try again.']);
  });
});
