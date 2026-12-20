// A fake WebSocket for the two sockets the app's main process holds (the sync hub and the
// who-is-online socket). It models exactly the surface the shared reconnecting engine uses, so
// the tests drive the REAL connect / retry / ping logic with fake timers and no network.
import { expect } from 'vitest';
import type { ReconnectingWebSocketLike } from '../../src/main/reconnecting-ws';

export class FakeSocket implements ReconnectingWebSocketLike {
  static instances: FakeSocket[] = [];
  listeners = new Map<string, Array<(...args: any[]) => void>>();
  sent: string[] = [];
  closeCalls: Array<{ code?: number; reason?: string }> = [];
  readyState = 0; // CONNECTING; flips to OPEN (1) on emit('open') and CLOSED (3) on emit('close')
  constructor(public url: string, public opts: { headers: Record<string, string> }) {
    FakeSocket.instances.push(this);
  }
  on(event: string, listener: (...args: any[]) => void) {
    const arr = this.listeners.get(event) ?? [];
    arr.push(listener);
    this.listeners.set(event, arr);
    return this;
  }
  send(data: string) { this.sent.push(data); }
  close(code?: number, reason?: string) { this.closeCalls.push({ code, reason }); }
  emit(event: string, ...args: any[]) {
    if (event === 'open') this.readyState = 1;
    if (event === 'close') this.readyState = 3;
    for (const cb of this.listeners.get(event) ?? []) cb(...args);
  }
  /** Deliver a server frame (JSON-encoded, as the real socket would). */
  frame(msg: unknown) { this.emit('message', JSON.stringify(msg)); }
  /** Every frame this side wrote, parsed. */
  sentFrames(): any[] { return this.sent.map((s) => JSON.parse(s)); }
}

/** Walk the reconnect ladder: after each unexpected close the next socket must appear exactly at
 *  `delays[i]` ms, not a tick earlier. Returns nothing; the last socket is left closed-and-retrying. */
export function expectBackoffLadder(delays: number[], advance: (ms: number) => void) {
  const base = FakeSocket.instances.length;
  FakeSocket.instances[base - 1].emit('close', 1006, 'blip');
  delays.forEach((delay, i) => {
    advance(delay - 1);
    expect(FakeSocket.instances).toHaveLength(base + i); // not a tick early
    advance(1);
    expect(FakeSocket.instances).toHaveLength(base + i + 1);
    FakeSocket.instances[base + i].emit('close', 1006, 'blip');
  });
}
