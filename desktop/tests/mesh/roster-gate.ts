// A pass-through in front of a relay (the stand-in or the real Worker) that can hold back the device-list statements on their way to it, so a test can make a device
// reach a group BEFORE the relay has been told that device belongs there.
import { WebSocket, WebSocketServer } from 'ws';
import type { AddressInfo } from 'node:net';
import { unpackMessage } from '../../src/shared/mesh-protocol';

export async function rosterGate(target: string): Promise<{ url: string; held: () => number; hold(): void; release(): void; close(): Promise<void> }> {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await new Promise<void>((r) => wss.once('listening', () => r()));
  let holding = false; const queue: Array<() => void> = []; let held = 0;
  wss.on('connection', (down, req) => {
    const up = new WebSocket(target + (req.url ?? ''), { headers: { host: req.headers.host ?? '' } }); // WHY the host header: the sign-in is bound to the address the device dialled
    const early: Array<[Buffer, boolean]> = [];
    const forward = (d: Buffer, bin: boolean): void => { if (up.readyState === WebSocket.OPEN) up.send(d, { binary: bin }); else early.push([d, bin]); };
    up.on('open', () => { for (const [d, b] of early.splice(0)) up.send(d, { binary: b }); });
    down.on('message', (d: Buffer, bin) => {
      const u = bin ? unpackMessage(d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength) as ArrayBuffer) : null;
      if (holding && u?.ok && (u.header as { op?: string }).op === 'roster-put') { held++; queue.push(() => forward(d, bin)); return; }
      forward(d, bin);
    });
    up.on('message', (d: Buffer, bin) => { if (down.readyState === WebSocket.OPEN) down.send(d, { binary: bin }); });
    const code = (c: number): number => (c === 1000 || (c >= 3000 && c < 5000) ? c : 1000);
    up.on('close', (c, why) => down.close(code(c), why)); down.on('close', () => up.close());
    up.on('error', () => down.terminate()); down.on('error', () => up.terminate());
  });
  return {
    url: `ws://127.0.0.1:${(wss.address() as AddressInfo).port}`, held: () => held,
    hold: () => { holding = true; }, release: () => { holding = false; for (const f of queue.splice(0)) f(); },
    close: async () => { for (const c of wss.clients) c.terminate(); await new Promise<void>((r) => wss.close(() => r())); },
  };
}
