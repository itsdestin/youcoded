// Same-wifi direct path through the REAL services (two devices, real loopback sockets, in-memory relay, virtual clock for everything else):
// a chat flows with the relay unreachable or switched off (the Phase 6 "done when" in miniature); the direct link cut mid-chat loses and doubles nothing;
// a removed device is dropped from the direct path as soon as the roster says so; and with the fence closed no socket is ever opened.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cc } from './support/store/fixtures';
import { serviceWorld } from './service-world';
import { LargeTransfers } from '../../src/main/mesh/files/large-fetch';
import { MeshFilesTransport } from '../../src/main/mesh/files/transport';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });

const SESSION = '2e7b1a90-5c3d-4e6f-8a21-9b0c4d7e3f66';
const CHAT = `claude-code:${SESSION}`;
const exchange = (n: number): Buffer[] => [cc.user(`direct question ${n}`, { sessionId: SESSION }), cc.block(`d${n}a`, 'end_turn', 'text', { sessionId: SESSION }), cc.turnDuration()];
type Dev = Awaited<ReturnType<ReturnType<typeof serviceWorld>['boot']>>;
const chatFile = (d: Dev): string => { const dir = path.join(d.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true }); return path.join(dir, `${SESSION}.jsonl`); };
const bytesOn = async (d: Dev): Promise<Buffer> => {
  const row = (await d.svc.chats()).find((r) => r.chatId === CHAT);
  if (!row || row.versions[0].lines === 0) return Buffer.alloc(0);
  return Buffer.concat(await d.svc.chatLines(row.versions[0].version, 0, row.versions[0].lines));
};
/** Two devices in one set, connected directly over loopback. */
async function pairedDirect(extra: { files?: boolean } = {}): Promise<{ A: Dev; B: Dev }> {
  W = serviceWorld(['A', 'B'], { direct: true, ...extra });
  const A = await W.boot('A'); const B = await W.boot('B');
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
  B.svc.directDial('127.0.0.1', A.svc.directPort() as number);
  await W.until(() => A.svc.status().directPeers.length === 1 && B.svc.status().directPeers.length === 1, 'connected directly', 5_000);
  return { A, B };
}

describe('same-wifi direct path, through real services', () => {
  it('a large file waiting on a device connected over the same wifi only never says that device is off', async () => {
    const { A, B } = await pairedDirect({ files: true });
    // the row as 90 quiet seconds of a slow link leave it (large-fetch.test.ts), for a file of some shared project
    vi.spyOn(MeshFilesTransport.prototype, 'projectAt').mockReturnValue({ o: { projectId: 'p' }, addedBy: async () => null } as never);
    vi.spyOn(LargeTransfers.prototype, 'refresh').mockResolvedValue(undefined);
    vi.spyOn(LargeTransfers.prototype, 'rows').mockReturnValue([{ path: 'v.mp4', size: 9, state: 'cant-now', done: 0, hasOld: false }]);
    A.carrier.setOnline(false);                                    // the relay no longer lists it; the same-wifi link stays
    await W.until(async () => !B.carrier.peersOn().length && B.svc.status().directPeers.length === 1, 'direct only', 5_000);
    expect(((await B.svc.largeFiles('/synthetic'))![0] as { from?: string }).from).toBeUndefined();
    B.svc.directCut();                                             // now it really is unreachable
    A.svc.directCut();
    await W.until(() => B.svc.status().directPeers.length === 0, 'cut', 5_000);
    expect(((await B.svc.largeFiles('/synthetic'))![0] as { from?: string }).from).toBe('A');
    vi.restoreAllMocks();
  }, 120_000);

  it('a chat written on A reaches B with the relay UNREACHABLE (both devices offline to it), byte for byte, within 2 s', async () => {
    const { A, B } = await pairedDirect();
    A.carrier.setOnline(false); B.carrier.setOnline(false);       // no relay at all: only the direct connection is left
    const file = chatFile(A);
    fs.writeFileSync(file, Buffer.concat([...exchange(1), ...exchange(2)]));
    await A.svc.chatFeedPoke();
    const used = await W.until(async () => (await bytesOn(B)).length === fs.readFileSync(file).length, 'B holds the chat over the direct link', 2_000);
    expect((await bytesOn(B)).equals(fs.readFileSync(file))).toBe(true);
    // and it keeps up as the chat grows
    fs.appendFileSync(file, Buffer.concat(exchange(3))); await A.svc.chatFeedPoke();
    await W.until(async () => (await bytesOn(B)).equals(fs.readFileSync(file)), 'B holds the growth', 2_000);
    if (process.env.MESH_REPORT) fs.appendFileSync(process.env.MESH_REPORT, `direct-only chat first lines on B: ${used} virtual ms\n`);
  }, 120_000);

  it('the relay switched OFF (it refuses to hold) while both are directly connected: the chat still arrives, and nothing waits for the relay', async () => {
    const { A, B } = await pairedDirect();
    W.hub.holdingOn = false; const storedBefore = W.hub.stored.length;
    const file = chatFile(A);
    fs.writeFileSync(file, Buffer.concat(exchange(1))); await A.svc.chatFeedPoke();
    await W.until(async () => (await bytesOn(B)).length === fs.readFileSync(file).length, 'B holds the chat with the relay off', 3_000);
    expect((await bytesOn(B)).equals(fs.readFileSync(file))).toBe(true);
    expect(W.hub.stored.length).toBe(storedBefore); // nothing was stored at the relay for the chat (it was off and not needed)
  }, 120_000);

  it('relay on, the direct link cut in the middle of the chat: nothing lost, nothing doubled', async () => {
    const { A, B } = await pairedDirect();
    const file = chatFile(A);
    fs.writeFileSync(file, Buffer.concat(exchange(1))); await A.svc.chatFeedPoke();
    await W.until(async () => (await bytesOn(B)).length === fs.readFileSync(file).length, 'first exchange arrives', 3_000);
    let n = 2;
    for (let i = 0; i < 6; i++) {
      fs.appendFileSync(file, Buffer.concat(exchange(n++))); await A.svc.chatFeedPoke();
      if (i === 2) { A.svc.directCut(); B.svc.directCut(); }      // the wifi drops mid-chat; the relay carries on
    }
    await W.until(async () => (await bytesOn(B)).equals(fs.readFileSync(file)), 'B holds every line after the cut', 30_000, 250);
    const rb = (await B.svc.chats()).find((r) => r.chatId === CHAT)!;
    expect(rb.versions[0].lines).toBe(fs.readFileSync(file).toString().split('\n').length - 1); // exactly the file's lines: none doubled
    expect(A.svc.status().directPeers.length).toBe(0);
  }, 180_000);

  it('a device removed from the roster is dropped from the direct path at once', async () => {
    const { A, B } = await pairedDirect();
    const bId = B.svc.status().deviceId;
    // WHY real time and a limit well under the carrier's own 5 s re-check (review F7): the old wait was exactly that long, so the test passed even when the removal did nothing and the backstop timer did the work.
    const t0 = Date.now();
    await A.svc.removeDevice(bId);
    await W.until(() => A.svc.status().directPeers.length === 0, 'A dropped B from the direct path', 1_500);
    expect(Date.now() - t0).toBeLessThan(3_000);
  }, 60_000);

  it('with the fence closed (no env flag) no direct socket exists', async () => {
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A');
    await A.svc.createSet();
    expect(A.svc.directPort()).toBeNull();
    expect(A.svc.status().directPeers).toEqual([]);
  }, 60_000);
});

describe('same-wifi direct path: network events (review N1)', () => {
  it('N1: a wake from sleep makes the service re-listen, and stopping the service stops listening for it', async () => {
    const { DirectCarrier } = await import('../../src/main/mesh/direct/peers');
    const spy = vi.spyOn(DirectCarrier.prototype, 'refreshInterfaces');
    let fire: () => void = () => undefined; let unsubscribed = false;
    W = serviceWorld(['A'], { direct: true });
    const A = await W.boot('A', { networkEvents: (cb) => { fire = cb; return () => { unsubscribed = true; }; } });
    await A.svc.createSet();
    expect(A.svc.directPort()).not.toBeNull();
    fire();
    await vi.waitFor(() => expect(spy).toHaveBeenCalled());
    await W.stopAll();
    expect(unsubscribed).toBe(true);
    spy.mockRestore();
  }, 60_000);
});

describe('engine state: how each device is reached (`path`)', () => {
  it('a device is "relay" until a same-wifi link forms, "direct" while it is up, "relay" again when it drops, and "offline" when nothing reaches it; each change pokes the screens', async () => {
    const { MeshDevicesUi } = await import('../../src/main/mesh/devices-ui');
    let pokes = 0;
    W = serviceWorld(['A', 'B'], { direct: true });
    const A = await W.boot('A', { onPresenceChange: () => { pokes++; } }); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
    const ui = new MeshDevicesUi(A.svc);
    const pathOfB = async (): Promise<string | undefined> => (await ui.state()).devices?.find((d) => !d.isThis)?.path;
    expect((await ui.state()).devices?.find((d) => d.isThis)?.path).toBeUndefined();
    // WHY a stand-in for the relay's "who is on": the test world gives the service a ready-made carrier, so the service does not ask a relay itself (devicesOnline); production does.
    let relayOn = true; const bId = B.svc.status().deviceId; const real = A.svc.devicesOnline.bind(A.svc);
    vi.spyOn(A.svc, 'devicesOnline').mockImplementation(async () => [...new Set([...(await real()), ...(relayOn ? [bId] : [])])]);
    await W.until(async () => (await pathOfB()) === 'relay', 'B shows as reached through the relay', 20_000);
    const before = pokes;
    B.svc.directDial('127.0.0.1', A.svc.directPort() as number);
    await W.until(async () => (await pathOfB()) === 'direct', 'B shows as direct once the link is up', 5_000);
    expect(pokes).toBeGreaterThan(before);            // the screens were told when the link formed
    const mid = pokes;
    A.svc.directCut(); B.svc.directCut();
    await W.until(async () => (await pathOfB()) === 'relay', 'back to relay when the link drops', 5_000);
    expect(pokes).toBeGreaterThan(mid);               // and when it dropped
    relayOn = false; B.carrier.setOnline(false);
    await W.until(async () => (await pathOfB()) === 'offline', 'offline when nothing reaches it', 20_000);
  }, 120_000);
});
