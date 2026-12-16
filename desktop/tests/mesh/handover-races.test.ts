// One writer per chat, phase D: the awkward cases around a handover, each with real services and the virtual clock: two takers at once, the holder vanishing before and after its seal, a restart in the middle,
// and the taker working while cut off. After each, every device must agree on ONE host and hold every line that was written (nothing deleted, no new root or lane).
// Run: nice -n 15 npx vitest run tests/mesh/handover-races.test.ts   (from desktop/)
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from '../../src/main/mesh/store/fixtures';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });

const SESSION = '7e1b3d59-6c20-4a84-b9f3-0d2e4f6a8c1b';
const CHAT = `claude-code:${SESSION}`;
type Dev = Awaited<ReturnType<ReturnType<typeof serviceWorld>['boot']>>;
const done = (n: number): Buffer[] => [cc.user(`question ${n}`, { sessionId: SESSION }), cc.block(`h${n}`, 'end_turn', 'text', { sessionId: SESSION }), cc.turnDuration()];
const fileOf = (d: Dev): string => { const dir = path.join(d.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true }); return path.join(dir, `${SESSION}.jsonl`); };
const rowOf = async (d: Dev) => (await d.svc.chats()).find((r) => r.chatId === CHAT);
const mark = (n: number): string => `"id":"h${n}"`;

async function three(history: Buffer[]) {
  W = serviceWorld(['A', 'B', 'C']);
  const A = await W.boot('A'); const B = await W.boot('B'); const C = await W.boot('C');
  await A.svc.createSet(); await W.pair('A', 'B'); await W.pair('A', 'C');
  await W.until(() => [A, B, C].every((d) => d.svc.status().rosterCount >= 4), 'everyone knows everyone', 90_000);
  fs.writeFileSync(fileOf(A), Buffer.concat(history)); await A.svc.chatFeedPoke();
  await W.until(async () => { for (const d of [B, C]) if ((await rowOf(d))?.lines !== history.length) return false; return true; }, 'B and C hold the chat', 30_000);
  return { A, B, C };
}
/** Every raw copy of the chat on a device, as text. */
const copiesOf = async (d: Dev): Promise<Array<{ main: boolean; text: string }>> => {
  const r = (await rowOf(d))!;
  return Promise.all(r.versions.map(async (v) => ({ main: v.version === r.mainVersion, text: (await d.svc.chatLines(v.version, 0, v.lines)).map((b) => b.toString('utf8')).join('\n') })));
};
const agree = async (devs: Dev[], host: string | null = null): Promise<string> => {
  await W.elapse(20_000, 1_000);
  await W.until(async () => { const hs = await Promise.all(devs.map(async (d) => (await rowOf(d))?.hostDeviceName)); return hs.every((h) => !!h && (host ? h === host : h === hs[0])); }, 'every device shows the same host', 120_000, 250);
  await W.inSync(120_000);
  return (await rowOf(devs[0]))!.hostDeviceName as string;
};
const everyLineEverywhere = async (devs: Dev[], marks: number[]): Promise<void> => {
  for (const d of devs) {
    const cs = await copiesOf(d); const r = (await rowOf(d))!;
    expect(r.deleted, `${d.name}: not deleted`).toBe(false);
    expect(cs.length, `${d.name}: no third root or lane (copies: ${cs.length})`).toBeLessThanOrEqual(devs.length === 3 ? 3 : 2);
    for (const n of marks) expect(cs.some((c) => c.text.includes(mark(n))), `${d.name} still holds reply ${n} somewhere`).toBe(true);
  }
};

describe('races and failures around a handover', () => {
  it('two takers at once: one host everywhere, and every line is kept', async () => {
    const { A, B, C } = await three([...done(1), ...done(2)]);
    const fin = (await A.svc.finalTranscriptOf(CHAT))!; await A.svc.sealHead(CHAT, fin);
    await W.until(async () => (await B.svc.sealOf(CHAT)) !== null && (await C.svc.sealOf(CHAT)) !== null, 'B and C hear the seal', 60_000, 100);
    const outcomes: string[] = []; let settled = 0;
    for (const t of [B, C]) void t.svc.takeOver(CHAT, { reason: 'chip', knowing: true, final: fin }).then(() => outcomes.push(`${t.name} ok`), (e: Error) => outcomes.push(`${t.name} ${e.message.slice(0, 30)}`)).finally(() => { settled++; });
    await W.until(() => settled === 2, 'both takers finish', 120_000, 100);
    const host = await agree([A, B, C]);
    expect(['B', 'C']).toContain(host);
    await everyLineEverywhere([A, B, C], [1, 2]);
  }, 400_000);

  it('the holder vanishes BEFORE it sealed: Continue here works with no wait; the holder\'s unseen reply comes back as a labelled side version, nothing lost', async () => {
    const { A, B, C } = await three([...done(1), ...done(2)]);
    A.carrier.setOnline(false);
    fs.appendFileSync(fileOf(A), Buffer.concat(done(3))); await A.svc.chatFeedPoke();         // the holder worked on while cut off
    expect(await B.svc.sealOf(CHAT)).toBeNull();
    await B.svc.takeOver(CHAT, { reason: 'host-offline' });
    A.carrier.setOnline(true);
    expect(await agree([A, B, C], 'B')).toBe('B');
    await W.until(async () => (await rowOf(A))?.logicalVersions.length === 2 && (await rowOf(C))?.logicalVersions.length === 2, 'the holder\'s late reply is a second version', 120_000, 250);
    await everyLineEverywhere([A, B, C], [1, 2, 3]);
    for (const d of [A, B, C]) expect((await copiesOf(d)).find((c) => c.main)!.text, `${d.name}: the unseen reply is not in the main lineage`).not.toContain(mark(3));
  }, 400_000);

  it('the holder vanishes AFTER it sealed: a move with the sealed head in hand goes through; the holder returns and agrees', async () => {
    const { A, B, C } = await three([...done(1), ...done(2)]);
    const fin = (await A.svc.finalTranscriptOf(CHAT))!; await A.svc.sealHead(CHAT, fin);
    await W.until(async () => (await B.svc.sealOf(CHAT)) !== null, 'B hears the seal', 60_000, 100);
    A.carrier.setOnline(false);
    await B.svc.takeOver(CHAT, { reason: 'chip', knowing: true });                              // no named copy: the durable seal is what it waits for, and it is held
    A.carrier.setOnline(true);
    expect(await agree([A, B, C], 'B')).toBe('B');
    await everyLineEverywhere([A, B, C], [1, 2]);
  }, 400_000);

  it('a restart of the holder between the seal and the takeover: the seal is still there, the move completes, everyone agrees', async () => {
    const { A: A0, B, C } = await three([...done(1), ...done(2)]);
    const fin = (await A0.svc.finalTranscriptOf(CHAT))!; await A0.svc.sealHead(CHAT, fin);
    const sealed = await A0.svc.sealOf(CHAT);
    await W.until(async () => (await B.svc.sealOf(CHAT)) !== null, 'B hears the seal', 60_000, 100);
    await W.stop('A'); const A = await W.boot('A');
    await W.until(async () => (await A.svc.sealOf(CHAT))?.entry === sealed!.entry, 'the restarted holder reads its own seal from the log', 60_000, 100);
    await B.svc.takeOver(CHAT, { reason: 'chip', knowing: true, final: fin });
    expect(await agree([A, B, C], 'B')).toBe('B');
    await everyLineEverywhere([A, B, C], [1, 2]);
  }, 400_000);

  it('the taker is cut off while it takes over (it sleeps): it writes the takeover, and when it is back every device agrees', async () => {
    const { A, B, C } = await three([...done(1), ...done(2)]);
    const fin = (await A.svc.finalTranscriptOf(CHAT))!; await A.svc.sealHead(CHAT, fin);
    await W.until(async () => (await B.svc.sealOf(CHAT)) !== null, 'B hears the seal', 60_000, 100);
    B.carrier.setOnline(false);
    await B.svc.takeOver(CHAT, { reason: 'chip', knowing: true, final: fin });
    expect((await rowOf(A))!.hostDeviceName, 'nobody else has heard yet').toBe('A');
    B.carrier.setOnline(true);
    expect(await agree([A, B, C], 'B')).toBe('B');
    await everyLineEverywhere([A, B, C], [1, 2]);
  }, 400_000);
});
