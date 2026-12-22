// The super-host path over the relay, with NO direct path anywhere ("away from home"): the relay's live lane carries acknowledged offers to and from the super-host and the
// relay holds nothing; and the holding automation puts the relay's fallback on while the super-host is unreachable and off again when it returns.
// Real MeshServices over the in-memory relay (limits modelled), virtual clock. The relay's holding switch is flipped ONLY by the services themselves in these tests.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from '../../src/main/mesh/store/fixtures';
import { HoldingPolicy } from '../../src/main/mesh/holding-policy';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });
/** Frames the relay holds outside the device-list group (the relay always holds that one, by the owner's decision). */
const heldBeyondRoster = (): number => [...W.hub.groups].filter(([g]) => g !== 'roster').reduce((n, [, l]) => n + l.length, 0);


const SESSION = '3d8a1f66-2b5c-4e90-a7d4-1c6e9b0f5a22';
const SESSION2 = '9e4c7b13-6a20-4d85-b1f9-3a8d2c5e7041';
const CHAT = `claude-code:${SESSION}`; const CHAT2 = `claude-code:${SESSION2}`;
const exchange = (id: string, n: number): Buffer[] => [cc.user(`away question ${n}`, { sessionId: id }), cc.block(`a${n}a`, 'end_turn', 'text', { sessionId: id }), cc.turnDuration()];
type Dev = Awaited<ReturnType<ReturnType<typeof serviceWorld>['boot']>>;
const chatFile = (d: Dev, id: string): string => { const dir = path.join(d.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true }); return path.join(dir, `${id}.jsonl`); };
const bytesOn = async (d: Dev, chat: string): Promise<Buffer> => {
  const row = (await d.svc.chats()).find((r) => r.chatId === chat);
  if (!row || !row.versions[0] || row.versions[0].lines === 0) return Buffer.alloc(0);
  return Buffer.concat(await d.svc.chatLines(row.versions[0].version, 0, row.versions[0].lines));
};
const linesOn = async (d: Dev, chat: string): Promise<number> => (await d.svc.chats()).find((r) => r.chatId === chat)?.versions[0]?.lines ?? 0;

async function threeDevices() {
  W = serviceWorld(['A', 'S', 'B'], { keeperPath: true, keepers: ['S'] });   // no `direct`: every byte goes through the relay carrier
  const A = await W.boot('A'); const S = await W.boot('S'); const B = await W.boot('B');
  await A.svc.createSet(); await W.pair('A', 'S'); await W.pair('A', 'B');
  await W.until(() => [A, S, B].every((d) => d.svc.status().rosterCount >= 5), 'everyone knows everyone', 120_000);
  return { A, S, B };
}

describe('holding policy (pure)', () => {
  it('follows the rules: user off wins; nothing without a keeper; flips only after the state held steady; restarts its clock at every change', () => {
    const p = new HoldingPolicy({ onGraceMs: 20, offGraceMs: 10 });
    const base = { haveKeepers: true, userOff: false };
    expect(p.review({ ...base, now: 0, keeperReachable: true, holding: true })).toEqual({ action: null, wakeInMs: 10 });
    expect(p.review({ ...base, now: 9, keeperReachable: true, holding: true })).toEqual({ action: null, wakeInMs: 1 });
    expect(p.review({ ...base, now: 10, keeperReachable: true, holding: true })).toEqual({ action: 'off', wakeInMs: null });
    expect(p.review({ ...base, now: 11, keeperReachable: true, holding: false })).toEqual({ action: null, wakeInMs: null });
    expect(p.review({ ...base, now: 12, keeperReachable: false, holding: false })).toEqual({ action: null, wakeInMs: 20 });
    expect(p.review({ ...base, now: 15, keeperReachable: true, holding: false }).action).toBeNull();   // a blink: clock restarted, nothing flipped
    expect(p.review({ ...base, now: 16, keeperReachable: false, holding: false })).toEqual({ action: null, wakeInMs: 20 });
    expect(p.review({ ...base, now: 36, keeperReachable: false, holding: false })).toEqual({ action: 'on', wakeInMs: null });
    expect(p.review({ now: 50, haveKeepers: true, keeperReachable: false, userOff: true, holding: true })).toEqual({ action: 'off', wakeInMs: null });
    expect(p.review({ now: 51, haveKeepers: false, keeperReachable: false, userOff: false, holding: false })).toEqual({ action: null, wakeInMs: null });
  });
});

describe('who the super-host is', () => {
  it('every device learns which device is the super-host from its own signed statement; it can be withdrawn; a removed device no longer counts', async () => {
    const { A, S, B } = await threeDevices();
    await W.until(() => A.svc.status().keepers.length === 1 && B.svc.status().keepers.length === 1, 'the marker reached everyone', 30_000);
    const sId = S.svc.status().deviceId;
    expect(A.svc.keepers()).toEqual([sId]); expect(B.svc.isKeeper(sId)).toBe(true); expect(A.svc.isKeeper(A.svc.status().deviceId)).toBe(false);
    // revoked by its owner
    await S.svc.stopSuperHost();
    await W.until(() => A.svc.keepers().length === 0 && B.svc.keepers().length === 0, 'the withdrawal reached everyone', 30_000);
    await S.svc.makeSuperHost();
    await W.until(() => A.svc.isKeeper(sId), 'the role is back', 30_000);
    // a removed device's statement does not count
    await A.svc.removeDevice(sId);
    await W.until(() => A.svc.keepers().length === 0 && B.svc.keepers().length === 0, 'a removed keeper no longer counts', 60_000);
  }, 300_000);
});

describe('away from home: the super-host path over the relay, relay holding off', () => {
  it('A writes, S gets it, A goes off, B comes on and gets it from S; the relay stores nothing; then S unreachable turns the fallback on and S drains it on return', async () => {
    let { A, S, B } = await threeDevices();
    await W.until(() => A.svc.status().keepers.length === 1 && B.svc.status().keepers.length === 1, 'marker everywhere', 30_000);
    // the automation (not the test) switches the relay's holding off once the super-host has been reachable for a while
    await W.until(() => W.hub.holdingOn === false, 'the relay stopped holding by itself', 60_000, 500);
    const stored0 = heldBeyondRoster();
    expect(A.svc.status().waitingForSuperHost).toBe(false);

    // ---- A -> S while B sleeps; A sleeps; B wakes and gets it from S
    await W.stop('B');
    const file = chatFile(A, SESSION);
    fs.writeFileSync(file, Buffer.concat([...exchange(SESSION, 1), ...exchange(SESSION, 2)]));
    await A.svc.chatFeedPoke();
    await W.until(async () => (await bytesOn(S, CHAT)).length === fs.readFileSync(file).length, 'S holds the chat over the relay live lane', 20_000);
    // mid-chat: the chat grows while S goes away and comes back; nothing is lost or doubled
    fs.appendFileSync(file, Buffer.concat(exchange(SESSION, 3))); await A.svc.chatFeedPoke();
    S.carrier.setOnline(false);
    fs.appendFileSync(file, Buffer.concat(exchange(SESSION, 4))); await A.svc.chatFeedPoke();
    await W.elapse(5_000, 1_000);
    S.carrier.setOnline(true);
    await W.until(async () => (await bytesOn(S, CHAT)).equals(fs.readFileSync(file)), 'S caught up after its blink', 120_000, 500);
    expect(await linesOn(S, CHAT)).toBe(fs.readFileSync(file).toString().split('\n').length - 1);   // none doubled
    await W.stop('A');
    B = await W.boot('B');
    await W.until(async () => (await bytesOn(B, CHAT)).equals(fs.readFileSync(file)), 'B gets the chat from S alone', 120_000, 500);
    expect(await linesOn(B, CHAT)).toBe(await linesOn(S, CHAT));
    const stored1 = heldBeyondRoster();
    // ---- S unreachable with the fallback on
    S.carrier.setOnline(false);
    A = await W.boot('A');
    await W.until(() => W.hub.holdingOn === true, 'the relay holds again while the super-host is unreachable', 60_000, 500);
    const file2 = chatFile(B, SESSION2);
    fs.writeFileSync(file2, Buffer.concat(exchange(SESSION2, 1))); await B.svc.chatFeedPoke();
    await W.until(() => heldBeyondRoster() > stored1, 'the relay is holding B\'s frames', 30_000, 500);
    // S returns, drains, and the relay stops holding again
    S.carrier.setOnline(true);
    await W.until(async () => (await bytesOn(S, CHAT2)).equals(fs.readFileSync(file2)), 'S drained what the relay held', 120_000, 500);
    await W.until(() => W.hub.holdingOn === false, 'the relay stops holding again', 60_000, 500);
    const stored2 = heldBeyondRoster();
    // new writing after S is back stores nothing at the relay
    fs.appendFileSync(file2, Buffer.concat(exchange(SESSION2, 2))); await B.svc.chatFeedPoke();
    await W.until(async () => (await bytesOn(S, CHAT2)).equals(fs.readFileSync(file2)), 'S holds the new writing', 60_000, 500);
    expect(heldBeyondRoster()).toBe(stored2);
    await W.until(async () => (await bytesOn(A, CHAT2)).equals(fs.readFileSync(file2)), 'A gets B\'s chat too', 120_000, 500);
    expect(await linesOn(A, CHAT2)).toBe(fs.readFileSync(file2).toString().split('\n').length - 1);
    expect(stored0).toBeLessThanOrEqual(stored1);
    expect(W.logs.join('\n')).not.toContain('away question');
  }, 900_000);

  it('the owner\'s fallback-off switch always wins, and with the relay off and no super-host reachable the sender says "waiting for the super-host" and keeps the frame', async () => {
    const { A, S, B } = await threeDevices();
    await W.until(() => A.svc.status().keepers.length === 1 && B.svc.status().keepers.length === 1, 'marker everywhere', 30_000);
    await A.svc.setRelayHolding(false);                                  // the owner's own switch
    expect(A.svc.status().fallbackOff).toBe(true);
    await W.stop('S'); await W.stop('B');
    await W.elapse(30_000, 5_000);
    expect(W.hub.holdingOn).toBe(false);                                 // the automation did not turn the fallback on against the owner's switch
    const file = chatFile(A, SESSION);
    fs.writeFileSync(file, Buffer.concat(exchange(SESSION, 1))); await A.svc.chatFeedPoke();
    await W.until(() => A.svc.status().waitingForSuperHost, 'A names what it is waiting for', 60_000, 500);
    expect(W.logs.some((l) => l.startsWith('A waiting-for-super-host'))).toBe(true);
    // S comes back: the waiting frame is delivered (kept, not lost)
    const S2 = await W.boot('S');
    await W.until(async () => (await bytesOn(S2, CHAT)).equals(fs.readFileSync(file)), 'the kept chat reaches the super-host', 180_000, 500);
    await W.until(() => !A.svc.status().waitingForSuperHost, 'the waiting state clears', 60_000, 500);
    void S;
  }, 600_000);
});
