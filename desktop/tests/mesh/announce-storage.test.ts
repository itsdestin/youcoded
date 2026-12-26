// The server keeps a stored message until EVERY device has it, and takes at most 2048 device-list messages from one device. So an announcement
// that only repeats an earlier one must not be stored: with one device off, the repeats used up the allowance within a day and real changes were refused.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from './support/store/fixtures';
import { serviceWorld } from './service-world';
import { peekHeader } from '../../src/main/mesh/crypto/frames';
import { GROUP_ROSTER } from '../../src/main/mesh/wire';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });
const ID = '00000000-0000-4000-8000-000000000001';

describe('what is stored for a device that is off', () => {
  it('does not grow while nothing changes, and a real change is still stored and reaches it', async () => {
    W = serviceWorld(['A', 'B', 'C', 'D'], { headsEveryMs: 30_000 });
    const A = await W.boot('A'); const B = await W.boot('B'); await W.boot('C');
    await A.svc.createSet(); for (const n of ['B', 'C']) await W.pair('A', n);
    await W.until(() => ['A', 'B', 'C'].every((n) => W.devs[n].svc.status().activeDevices.length === 3), 'all three', 120_000, 500);
    const dir = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${ID}.jsonl`), Buffer.concat([cc.user('q', { sessionId: ID }), cc.block('m', 'end_turn', 'text', { sessionId: ID }), cc.turnDuration()]));
    await A.svc.chatFeedPoke(); await W.elapse(60_000);
    await W.stop('C'); await W.elapse(120_000);
    const stored = (): number => W.hub.stored.length;
    const before = stored();
    await W.elapse(30 * 60_000);
    expect(stored() - before).toBe(0);

    await W.boot('D'); await W.pair('A', 'D');
    await W.until(() => B.svc.status().activeDevices.length === 4, 'B hears of D', 120_000, 500);
    const C = await W.boot('C');
    await W.until(() => C.svc.status().activeDevices.length === 4, 'C hears of D', 300_000, 1_000);
  }, 900_000);
});

/** C's app stays running; A is only ever on while C is not. While C was away D was added and B removed (with a new key). */
describe('a device that is never on together with the others', () => {
  const HOUR = 3_600_000;
  async function awayThroughAChange() {
    W = serviceWorld(['A', 'B', 'C', 'D'], { headsEveryMs: HOUR });
    const A = await W.boot('A'); await W.boot('B'); const C = await W.boot('C');
    await A.svc.createSet(); for (const n of ['B', 'C']) await W.pair('A', n);
    await W.until(() => ['A', 'B', 'C'].every((n) => W.devs[n].svc.status().activeDevices.length === 3), 'all three', 120_000, 500);
    await W.elapse(2 * HOUR, 60_000);
    const id = Object.fromEntries(['A', 'B', 'C'].map((n) => [n, W.devs[n].svc.status().deviceId!]));
    C.carrier.setOnline(false);
    await W.boot('D'); await W.pair('A', 'D'); id.D = W.devs.D.svc.status().deviceId!;
    await W.stop('B');
    await W.during(A.svc.removeDevice(id.B), 'remove B', 3 * HOUR);
    await W.elapse(60_000); await W.stop('D'); await W.stop('A');
    const frames = () => W.hub.groups.get(GROUP_ROSTER)!;
    const head = (b: Buffer) => { const h = peekHeader(b); return { from: h.from.toString('hex'), to: h.to?.toString('hex') ?? null, kind: h.kind }; };
    /** One turn of each, never both on: C reads, then A (started again) reads and answers. */
    const turn = async (lose?: () => void): Promise<void> => {
      C.carrier.setOnline(true); await W.elapse(2 * HOUR, 60_000); C.carrier.setOnline(false);
      await W.boot('A'); await W.elapse(60_000); lose?.(); await W.stop('A');
    };
    const right = async (): Promise<boolean> => {
      const list = C.svc.status().activeDevices;
      const have = [...(await C.svc.keys.load())!.secrets.keys()]; const want = [...(await W.devs.A.svc.keys.load())!.secrets.keys()];
      return list.length === 3 && list.includes(id.D) && !list.includes(id.B) && want.every((l) => have.includes(l));
    };
    return { C, id, frames, head, turn, right };
  }

  it('ends right when one announcement and the answer to it are lost', async () => {
    const t = await awayThroughAChange();
    const junk = (pick: (h: { from: string; to: string | null; kind: string }) => boolean): void => { for (const f of t.frames()) { if (f.bytes.toString() !== 'gone' && pick(t.head(f.bytes))) f.bytes = Buffer.from('gone'); } };
    // everything A sent to all, and nothing of it left for C
    junk((h) => h.from === t.id.A && h.to === null);
    // C's first turn: it says what it holds. A reads that and answers, and the answer and A's own announcement are lost too
    await t.turn(() => junk((h) => h.from === t.id.A));
    for (let i = 0; i < 3; i++) { await W.elapse(13 * HOUR, HOUR); await t.turn(); }
    await W.boot('A'); // (A only to compare keys with: C is off)
    expect(await t.right()).toBe(true);
  }, 900_000);

  it('ends right when the server released everything stored for it and says so', async () => {
    const t = await awayThroughAChange();
    const all = t.frames();
    W.hub.floor.set(GROUP_ROSTER, all[all.length - 1].seq); W.hub.groups.set(GROUP_ROSTER, []);
    await t.turn(); await t.turn();
    await W.boot('A');
    expect(await t.right()).toBe(true);
  }, 900_000);
});
