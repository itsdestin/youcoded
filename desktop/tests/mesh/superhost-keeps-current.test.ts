// Phase 8 "done when", in miniature: a super-host keeps two sleeping devices current WITH THE RELAY'S HOLDING SWITCHED OFF.
// Real MeshServices A, S (the super-host: `keeper`), B over the in-memory relay (limits modelled, holding off), the same-wifi direct path on real loopback sockets, a virtual clock.
//   1. A writes a chat while S is on and B is off; A then goes off; S restarts; B comes on and gets the chat from S ALONE (A never runs again in this step).
//   2. The reverse: B writes a chat, goes off; A comes on and gets it from S alone.
// Nothing is stored at the relay in the whole test (the relay's `stored` list does not grow), so what B and A read can only have come from S.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from '../../src/main/mesh/store/fixtures';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });
/** Frames the relay holds outside the device-list group (the relay always holds that one, by the owner's decision). */
const heldBeyondRoster = (): number => [...W.hub.groups].filter(([g]) => g !== 'roster').reduce((n, [, l]) => n + l.length, 0);


const SESSION = '5c1d7e30-9a42-4b8e-b0f3-6e2a8d1c4f55';
const SESSION2 = '7a9e2c14-3b60-4d7a-8c15-0f4b6e9d2a31';
const CHAT = `claude-code:${SESSION}`;
const CHAT2 = `claude-code:${SESSION2}`;
const exchange = (id: string, n: number): Buffer[] => [cc.user(`sleepy question ${n}`, { sessionId: id }), cc.block(`s${n}a`, 'end_turn', 'text', { sessionId: id }), cc.turnDuration()];
type Dev = Awaited<ReturnType<ReturnType<typeof serviceWorld>['boot']>>;
const chatFile = (d: Dev, id: string): string => { const dir = path.join(d.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true }); return path.join(dir, `${id}.jsonl`); };
const bytesOn = async (d: Dev, chat: string): Promise<Buffer> => {
  const row = (await d.svc.chats()).find((r) => r.chatId === chat);
  if (!row || row.versions[0].lines === 0) return Buffer.alloc(0);
  return Buffer.concat(await d.svc.chatLines(row.versions[0].version, 0, row.versions[0].lines));
};
/** What a person's wifi does: the super-host finds the other device (a real run uses discovery). */
const meet = async (s: Dev, other: Dev): Promise<void> => {
  s.svc.directDial('127.0.0.1', other.svc.directPort() as number);
  await W.until(() => s.svc.status().directPeers.includes(other.svc.status().deviceId), `${other.name} connected to the super-host`, 10_000);
};

describe('a super-host keeps two sleeping devices current, relay holding off', () => {
  it('A writes while B sleeps, A sleeps, S restarts, B wakes and gets the chat from S alone; then the reverse', async () => {
    W = serviceWorld(['A', 'S', 'B'], { direct: true, keepers: ['S'] });
    let A = await W.boot('A'); let S = await W.boot('S'); let B = await W.boot('B');
    expect(S.svc.status().keeper).toBe(true);
    expect(A.svc.status().keeper).toBe(false);
    await A.svc.createSet();
    await W.pair('A', 'S'); await W.pair('A', 'B');
    await W.until(() => [A, S, B].every((d) => d.svc.status().rosterCount >= 5), 'everyone knows everyone', 120_000);
    W.hub.holdingOn = false; const storedBefore = heldBeyondRoster();      // the relay keeps nothing from here on

    // ---- 1. A -> S while B sleeps; A sleeps; S restarts; B wakes
    await W.stop('B');
    await meet(S, A);
    const file = chatFile(A, SESSION);
    fs.writeFileSync(file, Buffer.concat([...exchange(SESSION, 1), ...exchange(SESSION, 2)]));
    await A.svc.chatFeedPoke();
    await W.until(async () => (await bytesOn(S, CHAT)).length === fs.readFileSync(file).length, 'S holds the chat A wrote', 10_000);
    expect((await bytesOn(S, CHAT)).equals(fs.readFileSync(file))).toBe(true);
    await W.stop('A');                                                       // the laptop that wrote it is off for good (this step)
    await W.stop('S'); S = await W.boot('S');                                // the super-host restarts: what it holds is on disk
    expect(S.svc.status().keeper).toBe(true);
    B = await W.boot('B');
    await meet(S, B);
    await W.until(async () => (await bytesOn(B, CHAT)).length === fs.readFileSync(file).length, 'B gets the chat from S alone', 30_000);
    expect((await bytesOn(B, CHAT)).equals(fs.readFileSync(file))).toBe(true);
    // B's list says who wrote it (A), not that S did
    const row = (await B.svc.chats()).find((r) => r.chatId === CHAT)!;
    expect(row.hostDeviceName).toBe('A');
    expect(row.behindBy).toBe(0);

    // ---- 2. the reverse: B writes, B sleeps, A wakes and reads it from S alone
    await meet(S, B);
    const file2 = chatFile(B, SESSION2);
    fs.writeFileSync(file2, Buffer.concat(exchange(SESSION2, 1)));
    await B.svc.chatFeedPoke();
    await W.until(async () => (await bytesOn(S, CHAT2)).length === fs.readFileSync(file2).length, 'S holds the chat B wrote', 10_000);
    await W.stop('B');
    A = await W.boot('A');
    await meet(S, A);
    await W.until(async () => (await bytesOn(A, CHAT2)).length === fs.readFileSync(file2).length, 'A gets B\'s chat from S alone', 30_000);
    expect((await bytesOn(A, CHAT2)).equals(fs.readFileSync(file2))).toBe(true);
    // A still has its own chat too (nothing was replaced or doubled)
    expect((await bytesOn(A, CHAT)).equals(fs.readFileSync(file))).toBe(true);

    // the relay stored nothing the whole time, and no device ever lost its connection to a flood
    expect(heldBeyondRoster()).toBe(storedBefore);
    // the super-host kept everything: no chat on it has evicted lines
    for (const r of await S.svc.chats()) for (const v of r.versions) expect(v.lines).toBeGreaterThan(0);
    // chat text is never in a log
    expect(W.logs.join('\n')).not.toContain('sleepy question');
  }, 600_000);

  it('a keeper refuses to start without the chat store, and names why; a normal device is unaffected', async () => {
    const { MeshService } = await import('../../src/main/mesh/service');
    const { insecureTestSealer } = await import('../../src/main/mesh/keystore');
    const { tmp } = await import('./helpers');
    const dir = tmp('keeper-refuse-'); const logs: string[] = [];
    const svc = new MeshService({ userData: dir, sealer: insecureTestSealer({ testMode: true }), testMode: true, deviceName: 'S', platform: 'linux', log: (e) => logs.push(e), keeper: true });
    await expect(svc.start()).rejects.toThrow('keeper-needs-chat-store');
    expect(logs).toContain('keeper-refused');
    expect(fs.existsSync(path.join(dir, 'mesh'))).toBe(false);                 // nothing was created
  });
});
