// Host changes through the REAL services (three devices, in-memory relay, virtual clock): a takeover while the host is offline, the old host learning of it and
// speaking for its tail, two devices taking over at once, deleting and restoring a named version, a restart in the middle, and the chat list showing everything.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from './support/store/fixtures';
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

/** The words of the chat a person opens from the list: the lines of its main copy, read on that device. '' = there is no main copy to open. */
const opened = async (d: Dev): Promise<string> => {
  const v = (await rowOf(d))?.mainVersion; if (!v) return '';
  const head = (await d.svc.repHeads()).find((h) => h.version === v); if (!head) return '';
  return (await d.svc.chatLines(v, 0, head.lines)).map((l) => l.toString('utf8')).join('\n');
};
/** The chat's device was removed. What a person must see on every device that is left: the chat opens with every line, and it says who had it. */
const seesRemovedHost = async (devs: Dev[], removed: string, words: string[]): Promise<void> => {
  await W.until(async () => { for (const d of devs) { const r = await rowOf(d); if (!r?.notices.some((n) => n.row === 'host-removed' && n.host === removed)) return false; const text = await opened(d); if (!words.every((w) => text.includes(w))) return false; } return true; },
    'the chat opens with every line and says whose it was', 90_000, 250);
  for (const d of devs) expect((await rowOf(d))!.hostDevice).toBe(removed);
};

/** A, B and C in one set; A hosts a chat with two finished exchanges and an unfinished reply, and B and C hold it. */
async function three(history: Buffer[], opts: { noSessionOnB?: boolean } = {}) {
  W = serviceWorld(['A', 'B', 'C']);
  // (the test world has no app attached, and without one the service assumes a session may be open and will not replace a chat file: noSessionOnB says none is)
  const A = await W.boot('A'); const B = await W.boot('B', opts.noSessionOnB ? { chatInUse: () => false } : {}); const C = await W.boot('C');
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

  it('Continue here works while two other Continue-heres are still unsettled, and the line it does not carry on from is kept in full', async () => {
    const hist = [...done(1), ...done(2)];
    let { A, B, C } = await three(hist);
    // A writes one more exchange that C never hears of, so B's "Continue here" carries on from a later point than C's. WHY: with equal points whichever of the two
    // sorts first compares them at once, and there is no unsettled moment to press the button in (it made this test fail two runs in eight)
    C.carrier.setOnline(false);
    const more = [...hist, ...done(3)];
    fs.writeFileSync(fileOf(A), Buffer.concat(more)); await A.svc.chatFeedPoke();
    await W.until(async () => (await rowOf(B))?.lines === more.length, 'B holds it', 30_000, 250);
    A.carrier.setOnline(false); B.carrier.setOnline(false);
    fs.writeFileSync(fileOf(B), Buffer.concat([...more, ...done(10), ...done(11)])); await B.svc.chatFeedPoke();
    fs.writeFileSync(fileOf(C), Buffer.concat([...hist, ...done(20)])); await C.svc.chatFeedPoke();
    await B.svc.takeOver(CHAT, { reason: 'host-offline' });
    await C.svc.takeOver(CHAT, { reason: 'host-offline' });
    // B (whose takeover point is later, so it is the one that would compare them) is heard and goes again; then A hears C's. A holds both, unsettled.
    B.carrier.setOnline(true); A.carrier.setOnline(true);
    await W.until(async () => (await rowOf(A))?.hostDevice === hexOf(B), 'A hears B', 30_000);
    // WHY B's app is stopped, not just disconnected: still running it could compare the two lines (and settle them) before A is seen unsettled
    await W.stop('B'); C.carrier.setOnline(true);
    await W.until(async () => (await rowOf(A))?.state === 'checking', 'A cannot settle the chat', 30_000, 250);
    await A.svc.takeOver(CHAT, { reason: 'host-offline', knowing: true });
    expect((await rowOf(A))!).toMatchObject({ state: 'ok', hostDevice: hexOf(A) });
    B = await W.boot('B');
    // C's line is shorter than the point A carried on from and differs from it: it is kept as a second version, whole, on every device, not counted as nothing lost
    const keptOfC = async (d: Dev): Promise<boolean> => {
      const dec = await (d.svc as any).hostChange.decision(CHAT);
      const tail = dec.tails.find((x: { by: string; owner: string; fate: string }) => x.by === hexOf(A) && x.owner === hexOf(C) && x.fate === 'version');
      return !!tail && dec.versions[tail.version].atLines === 0;
    };
    await W.until(async () => (await keptOfC(A)) && (await keptOfC(B)) && (await keptOfC(C)), 'the other line is a version', 120_000, 500);
    await sameEverywhere([A, B, C], 90_000);
    expect((await rowOf(B))!.hostDevice).toBe(hexOf(A));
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

  it('Continue here still works when the host was removed and no host entry is left to take over (the tap says what is true instead of failing by name)', async () => {
    // WHY: a removed device's entries still count (the removal rule), so the chat keeps its history but has no device that runs it. A takeover, whatever reason it
    // carries (the chip too), must work from there.
    const { A, B, C } = await three([...done(1), ...done(2)]);
    await C.svc.removeDevice(hexOf(A));
    await seesRemovedHost([B, C], hexOf(A), ['h1', 'h2']);
    const entry = await B.svc.takeOver(CHAT, { reason: 'chip' });
    expect(entry).toMatch(/^[0-9a-f]{64}$/);
    await W.until(async () => (await rowOf(C))?.hostDevice === hexOf(B), 'C sees B as host', 30_000);
    expect((await rowOf(B))!.hostDevice).toBe(hexOf(B));
    for (const d of [B, C]) { const text = await opened(d); expect(text).toContain('h1'); expect(text).toContain('h2'); }
  }, 300_000);

  it('Continue here after the chat\'s device was removed carries on from that device\'s copy, not from an older copy another device holds', async () => {
    const { A, B, C } = await three([...done(1), ...done(2)], { noSessionOnB: true });
    fs.writeFileSync(fileOf(B), Buffer.concat(done(1))); await B.svc.chatFeedPoke();      // B also has the start of this chat, from before
    await W.until(async () => (await C.svc.repHeads()).length >= 2, 'C holds both copies', 60_000, 250);
    await C.svc.removeDevice(hexOf(A));
    await seesRemovedHost([B, C], hexOf(A), ['h1', 'h2']);
    await B.svc.takeOver(CHAT, { reason: 'host-offline' });
    await W.until(async () => (await rowOf(C))?.hostDevice === hexOf(B), 'C sees B as host', 30_000);
    for (const d of [B, C]) await W.until(async () => (await opened(d)).includes('h2'), 'the continued chat holds the removed device\'s last reply', 90_000, 250);
  }, 300_000);

  it('a removed device\'s side of a split that was never compared keeps its replies where they can be read, on every device that is left', async () => {
    // WHY: the decide fuzzer excuses exactly this case (it keeps one line chain per device, so it cannot show it). The product keeps one copy per writer; this holds it to that.
    const hist = [...done(1), ...done(2)];
    const { A, B, C } = await three(hist);
    A.carrier.setOnline(false); B.carrier.setOnline(false); C.carrier.setOnline(false);
    await B.svc.takeOver(CHAT, { reason: 'host-offline' });
    await C.svc.takeOver(CHAT, { reason: 'host-offline' });
    fs.writeFileSync(fileOf(B), Buffer.concat([...hist, ...done(10)])); await B.svc.chatFeedPoke();
    fs.writeFileSync(fileOf(C), Buffer.concat([...hist, ...done(20)])); await C.svc.chatFeedPoke();
    // only A hears B (C is away), then B is removed before anything could compare the two sides
    B.carrier.setOnline(true); A.carrier.setOnline(true);
    const readable = async (d: Dev): Promise<string> => {
      let text = '';
      for (const v of (await rowOf(d))?.versions ?? []) { const head = (await d.svc.repHeads()).find((h) => h.version === v.version); if (head) text += (await d.svc.chatLines(v.version, 0, head.lines)).map((l) => l.toString('utf8')).join(''); }
      return text;
    };
    await W.until(async () => (await readable(A)).includes('h10'), 'A holds B\'s reply', 60_000, 250);
    await A.svc.removeDevice(hexOf(B)); await W.stop('B');
    C.carrier.setOnline(true);
    await W.until(async () => { for (const d of [A, C]) { const text = await readable(d); if (!text.includes('h10') || !text.includes('h20')) return false; if ((await rowOf(d))!.state !== 'ok') return false; } return true; },
      'both sides can be read on both devices', 120_000, 500);
    await sameEverywhere([A, C], 90_000);
  }, 400_000);

  it('removing the device a chat was continued on leaves the chat with a main copy that opens, when that device\'s copy added nothing', async () => {
    // WHY (random simulator seeds 600170 and 610153): the removed device's identical copy was not listed, and it was the copy the chat pointed at, so the chat had none
    const { A, B, C } = await three([...done(1), ...done(2)], { noSessionOnB: true });
    await B.svc.takeOver(CHAT, { reason: 'host-offline' });
    // B's copy is the one the takeover itself makes (a resume, no new reply): nothing in it that A's copy does not have
    await W.until(async () => (await rowOf(C))?.hostDevice === hexOf(B) && (await rowOf(C))!.versions.length >= 1 && (await C.svc.repHeads()).length >= 2, 'C holds both copies', 60_000, 250);
    await C.svc.removeDevice(hexOf(B));
    await seesRemovedHost([A, C], hexOf(B), ['h1', 'h2']);
  }, 300_000);

  it('a taker\'s own copy holds only its own lines: the old host\'s later reply stays in the old host\'s copy, and both finished replies are kept in some version on every device', async () => {
    // WHY (proof for the simulator\'s one-chain-per-device simplification): the store keeps every writer\'s lines in that writer\'s own copy, so lines of the old host can
    // never sit on top of the taker\'s lines in one chain. The mix the simulator once produced (and its fix) has no product twin.
    const hist = [...done(1), ...done(2)];
    const { A, B, C } = await three(hist);
    A.carrier.setOnline(false);
    await B.svc.takeOver(CHAT, { reason: 'host-offline' });
    await W.until(async () => (await rowOf(C))?.hostDevice === hexOf(B), 'C sees B as host', 10_000);
    fs.writeFileSync(fileOf(B), Buffer.concat([...hist, ...done(4)])); await B.svc.chatFeedPoke();      // the taker finishes a reply of its own
    fs.writeFileSync(fileOf(A), Buffer.concat([...hist, ...done(3)])); await A.svc.chatFeedPoke();      // the old host, away, finished a reply the taker never saw
    A.carrier.setOnline(true);
    await sameEverywhere([A, B, C], 90_000);
    await W.until(async () => { const r = await rowOf(C); return !!r && r.state === 'ok' && r.logicalVersions.length === 2; }, 'C lists the host version and the old host\'s reply as a second version', 90_000, 250);
    // read every version of the chat on C: which finished replies does each hold, and whose copy is it
    const found: Array<{ writer: string; text: string }> = [];
    for (const h of await C.svc.repHeads()) {
      const lines = await C.svc.chatLines(h.version, 0, h.lines);
      found.push({ writer: h.version, text: lines.map((l) => l.toString('utf8')).join('\n') });
    }
    const holding = (needle: string): number => found.filter((f) => f.text.includes(needle)).length;
    expect(holding('h3')).toBeGreaterThan(0);   // the old host\'s finished reply is shown somewhere
    expect(holding('h4')).toBeGreaterThan(0);   // the taker\'s finished reply is shown somewhere
    expect(found.filter((f) => f.text.includes('h3') && f.text.includes('h4'))).toEqual([]);   // and no copy mixes the two writers\' lines
  }, 400_000);

  it('the old host retook the chat and was then removed: the chat still opens with every reply, says whose it was, and continues with all of them', async () => {
    const hist = [...done(1), ...done(2)];
    const { A, B, C } = await three(hist, { noSessionOnB: true });
    A.carrier.setOnline(false);
    await B.svc.takeOver(CHAT, { reason: 'host-offline' });
    await W.until(async () => (await rowOf(C))?.hostDevice === hexOf(B), 'C sees B as host', 10_000);
    fs.writeFileSync(fileOf(A), Buffer.concat([...hist, ...done(3)])); await A.svc.chatFeedPoke();      // the old host finishes a reply the taker never saw
    A.carrier.setOnline(true);
    await W.until(async () => (await rowOf(A))?.hostDevice === hexOf(B), 'A learns B took over', 30_000);
    await W.until(async () => (await (C.svc as any).hostChange.decision(CHAT)).tails.some((t: { fate: string }) => t.fate === 'version'), 'A\'s own release of its tail is in', 60_000, 250);
    await A.svc.takeOver(CHAT, { reason: 'host-offline' });                                              // A takes the chat back, then writes a reply of the new era
    await W.until(async () => (await rowOf(C))?.hostDevice === hexOf(A), 'C sees A retook', 30_000);
    fs.appendFileSync(fileOf(A), Buffer.concat(done(4))); await A.svc.chatFeedPoke();
    await W.until(async () => (await rowOf(C))?.lines === hist.length + 6, 'C holds A\'s copy in full', 60_000, 250);
    await C.svc.removeDevice(hexOf(A));
    // the person: the chat opens, holds BOTH of A's replies (the one finished before it took the chat back and the one after), and says it was A's
    await seesRemovedHost([B, C], hexOf(A), ['h2', 'h3', 'h4']);
    // and "Continue here" carries all of it on, on a device that never ran those replies
    await B.svc.takeOver(CHAT, { reason: 'host-offline' });
    await W.until(async () => (await rowOf(C))?.hostDevice === hexOf(B), 'C sees B as host', 30_000);
    for (const d of [B, C]) await W.until(async () => { const text = await opened(d); return ['h2', 'h3', 'h4'].every((w) => text.includes(w)); }, 'the continued chat holds every line', 90_000, 250);
  }, 600_000);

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
