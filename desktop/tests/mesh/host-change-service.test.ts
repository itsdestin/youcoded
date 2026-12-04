// Host changes through the REAL services (three devices, in-memory relay, virtual clock): a takeover while the host is offline, the old host learning of it and
// speaking for its tail, two devices taking over at once, deleting and restoring a named version, a restart in the middle, and the chat list showing everything.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from '../../src/main/mesh/store/fixtures';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });

const SESSION = '6a3f9d20-1b4c-4e8a-b5d7-2c9e0f1a7b44';
const CHAT = `claude-code:${SESSION}`;
type Dev = Awaited<ReturnType<ReturnType<typeof serviceWorld>['boot']>>;
const done = (n: number): Buffer[] => [cc.user(`question ${n}`, { sessionId: SESSION }), cc.block(`h${n}`, 'end_turn', 'text', { sessionId: SESSION }), cc.turnDuration()];
const unfinished = (n: number): Buffer[] => [cc.user(`half ${n}`, { sessionId: SESSION }), cc.block(`u${n}`, 'tool_use', 'tool_use', { sessionId: SESSION })];
const fileOf = (d: Dev): string => { const dir = path.join(d.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true }); return path.join(dir, `${SESSION}.jsonl`); };
const rowOf = async (d: Dev) => (await d.svc.chats()).find((r) => r.chatId === CHAT);
const hexOf = (d: Dev): string => d.svc.status().deviceId;
/** What a device shows for the chat, reduced to what must be the same everywhere. */
const shown = async (d: Dev) => { const r = (await rowOf(d))!; return JSON.stringify({ host: r.hostDevice, state: r.state, deleted: r.deleted, versions: r.logicalVersions.map((v) => ({ id: v.id, stableId: v.stableId, host: v.host, tail: v.tail, deleted: v.deleted })) }); };

/** A, B and C in one set; A hosts a chat with two finished exchanges and an unfinished reply, and B and C hold it. */
async function three(history: Buffer[]) {
  W = serviceWorld(['A', 'B', 'C']);
  const A = await W.boot('A'); const B = await W.boot('B'); const C = await W.boot('C');
  await A.svc.createSet(); await W.pair('A', 'B'); await W.pair('A', 'C');
  await W.until(() => [A, B, C].every((d) => d.svc.status().rosterCount >= 4), 'everyone knows everyone', 90_000);
  fs.writeFileSync(fileOf(A), Buffer.concat(history));
  await A.svc.chatFeedPoke();
  await W.until(async () => { for (const d of [B, C]) { const r = await rowOf(d); if (!r || r.hostDeviceName !== 'A' || r.lines !== history.length) return false; } return true; }, 'B and C hold the chat hosted by A', 10_000);
  return { A, B, C };
}
const sameEverywhere = async (devs: Dev[], limit = 30_000): Promise<void> => { await W.until(async () => new Set(await Promise.all(devs.map(shown))).size === 1, 'every device shows the same thing', limit, 250); };

describe('host changes, through real services', () => {
  it('B takes over while A is offline; A returns, learns it and speaks for its tail; all three show the same host and A is told by name', async () => {
    const { A, B, C } = await three([...done(1), ...done(2), ...unfinished(3)]);
    A.carrier.setOnline(false);
    const entry = await B.svc.takeOver(CHAT, { reason: 'host-offline' });
    expect(entry).toMatch(/^[0-9a-f]{64}$/);
    await W.until(async () => (await rowOf(C))?.hostDevice === hexOf(B), 'C sees B as host', 10_000);
    expect((await rowOf(C))!.hostDeviceName).toBe('B');
    A.carrier.setOnline(true);
    await W.until(async () => (await rowOf(A))?.hostDevice === hexOf(B), 'A learns B took over', 30_000);
    await sameEverywhere([A, B, C]);
    for (const d of [A, B, C]) expect((await rowOf(d))!.hostDeviceName).toBe('B');
    // A is told, by name, that its unfinished reply was discarded; A wrote the release for the tail it held
    await W.until(async () => (await rowOf(A))!.notices.some((n) => n.row === 'continued-elsewhere'), 'A gets the continued-elsewhere notice', 30_000);
    const notice = (await rowOf(A))!.notices.find((n) => n.row === 'continued-elsewhere') as { by: string; discardedUnfinished: boolean };
    expect(notice).toMatchObject({ by: hexOf(B), discardedUnfinished: true });
    expect((await rowOf(B))!.notices.some((n) => n.row === 'continued-elsewhere')).toBe(false);
    // taking over a chat you already host is refused by name
    await expect(B.svc.takeOver(CHAT)).rejects.toThrow('already-host');
  }, 300_000);

  it('two devices take over at once: pending, then one host plus a second version, identical on every device', async () => {
    const hist = [...done(1), ...done(2)];
    const { A, B, C } = await three(hist);
    A.carrier.setOnline(false); B.carrier.setOnline(false); C.carrier.setOnline(false);
    // both continue the chat on their own, with the same history and a finished reply of their own, and both tap Continue here
    fs.writeFileSync(fileOf(B), Buffer.concat([...hist, ...done(10)])); await B.svc.chatFeedPoke();
    fs.writeFileSync(fileOf(C), Buffer.concat([...hist, ...done(20)])); await C.svc.chatFeedPoke();
    await B.svc.takeOver(CHAT, { reason: 'no-connection' });
    await C.svc.takeOver(CHAT, { reason: 'no-connection' });
    expect((await rowOf(B))!.hostDevice).toBe(hexOf(B));
    B.carrier.setOnline(true); C.carrier.setOnline(true);
    await W.until(async () => { const b = await rowOf(B); return !!b && b.state === 'ok' && b.logicalVersions.length === 2; }, 'B settled with a second version', 60_000, 250);
    A.carrier.setOnline(true);
    await sameEverywhere([A, B, C], 90_000);
    const rows = await Promise.all([A, B, C].map(rowOf));
    expect(new Set(rows.map((r) => r!.hostDevice)).size).toBe(1);
    expect([hexOf(B), hexOf(C)]).toContain(rows[0]!.hostDevice);
    expect(rows[0]!.logicalVersions.length).toBe(2);
    expect(rows[0]!.logicalVersions.filter((v) => v.main).length).toBe(1);
    expect(rows[0]!.state).toBe('ok');
  }, 400_000);

  it('a delete naming a version reaches the others, a device that was away obeys it on return, and restore brings it back', async () => {
    const { A, B, C } = await three([...done(1)]);
    C.carrier.setOnline(false);
    const stable = (await rowOf(A))!.logicalVersions.find((v) => v.main)!.stableId as string;
    expect(stable).toMatch(/^[0-9a-f]{64}$/);
    await expect(A.svc.deleteChat(CHAT, 'not-a-version')).rejects.toThrow('unknown-version');
    await A.svc.deleteChat(CHAT, stable);
    await W.until(async () => (await rowOf(B))?.deleted === true, 'B shows it deleted', 10_000);
    expect((await rowOf(C))!.deleted).toBe(false);          // still away
    C.carrier.setOnline(true);
    await W.until(async () => (await rowOf(C))?.deleted === true, 'C obeys the delete it missed', 30_000);
    await B.svc.restoreChat(CHAT, stable);
    await W.until(async () => { for (const d of [A, B, C]) if ((await rowOf(d))?.deleted !== false) return false; return true; }, 'restore brings it back everywhere', 30_000, 250);
    await expect(B.svc.restoreChat(CHAT, stable)).rejects.toThrow('not-deleted');
  }, 300_000);

  it('everything stops in the middle of a takeover and starts again: the three agree after the restart', async () => {
    let { A, B, C } = await three([...done(1), ...unfinished(2)]);
    A.carrier.setOnline(false);
    await B.svc.takeOver(CHAT);
    await W.stop('B'); await W.stop('C');                     // B dies right after writing it, before most of it was sent
    B = await W.boot('B'); C = await W.boot('C');
    A.carrier.setOnline(true);
    await sameEverywhere([A, B, C], 90_000);
    for (const d of [A, B, C]) expect((await rowOf(d))!.hostDevice).toBe(hexOf(B));
    // and the old host stops in the middle of speaking for its tail
    await W.stop('A'); A = await W.boot('A');
    await sameEverywhere([A, B, C], 90_000);
    for (const d of [A, B, C]) expect((await rowOf(d))!.hostDevice).toBe(hexOf(B));
  }, 400_000);
});
