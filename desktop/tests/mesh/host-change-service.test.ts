// Host changes through the REAL services (three devices, in-memory relay, virtual clock): a takeover while the host is offline, the old host learning of it and
// its unsent lines staying readable, two devices taking over at once, deleting and restoring a named version, a restart in the middle, and the chat list showing everything.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from './support/store/fixtures';
import { serviceWorld } from './service-world';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';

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
const shown = async (d: Dev) => { const r = (await rowOf(d))!; return JSON.stringify({ host: r.hostDevice, state: r.state, deleted: r.deleted, versions: r.logicalVersions.map((v) => ({ id: v.id, stableId: v.stableId, host: v.host, deleted: v.deleted })), copies: r.versions.map((v) => [v.version, v.lines]).sort() }); };

/** The words of the chat a person opens from the list: the lines of its main copy, read on that device. '' = there is no main copy to open. */
const opened = async (d: Dev): Promise<string> => {
  const v = (await rowOf(d))?.mainVersion; if (!v) return '';
  const head = (await d.svc.repHeads()).find((h) => h.version === v); if (!head) return '';
  return (await d.svc.chatLines(v, 0, head.lines)).map((l) => l.toString('utf8')).join('\n');
};
const textOf = async (d: Dev, v: { version: string; lines: number }): Promise<string> => (await d.svc.chatLines(v.version, 0, v.lines)).map((l) => l.toString('utf8')).join('\n');
/** The second versions the list names on this device, as their words. */
const seconds = async (d: Dev): Promise<string[]> => { const r = await rowOf(d); return Promise.all((r?.versions ?? []).filter((v) => v.version !== r!.mainVersion && v.state !== 'not-copied-yet').map((v) => textOf(d, v))); };
const readable = async (d: Dev): Promise<string> => [await opened(d), ...(await seconds(d))].join('\n');
/** Would the app refuse to simply resume the chat here (the start gate)? */
const refused = async (d: Dev): Promise<boolean> => (await new MeshDevicesUi(d.svc).chatElsewhere('claude-code', SESSION)) === CHAT;
/** The chat's device was removed. What a person must see on every device that is left: the chat opens with every line, and it says who had it. */
const seesRemovedHost = async (devs: Dev[], removed: string, words: string[]): Promise<void> => {
  await W.until(async () => { for (const d of devs) { const r = await rowOf(d); if (r?.needsContinue !== 'removed') return false; const text = await opened(d); if (!words.every((w) => text.includes(w))) return false; } return true; },
    'the chat opens with every line and says whose it was', 90_000, 250);
  for (const d of devs) expect((await rowOf(d))!.hostDevice).toBe(removed);
  // nobody may simply resume it (two devices would then run it): only "Continue here"
  for (const d of devs) { expect((await rowOf(d))!.needsContinue).toBe('removed'); expect(await refused(d), 'a plain resume is refused').toBe(true); }
};

/** A, B and C in one set; A hosts a chat with two finished exchanges and an unfinished reply, and B and C hold it. */
async function three(history: Buffer[], opts: { noSessionOnB?: boolean; noSessions?: boolean; projectIsHere?: boolean } = {}) {
  W = serviceWorld(['A', 'B', 'C']);
  // (the test world has no app attached, and without one the service assumes a session may be open and will not replace a chat file: noSessionOnB says none is)
  const off = { chatInUse: () => false, ...(opts.projectIsHere ? { projectIsHere: async () => true } : {}) };
  const A = await W.boot('A', opts.noSessions ? off : {}); const B = await W.boot('B', opts.noSessions || opts.noSessionOnB ? off : {}); const C = await W.boot('C', opts.noSessions ? off : {});
  await A.svc.createSet(); await W.pair('A', 'B'); await W.pair('A', 'C');
  await W.until(() => [A, B, C].every((d) => d.svc.status().rosterCount >= 4), 'everyone knows everyone', 90_000);
  fs.writeFileSync(fileOf(A), Buffer.concat(history));
  await A.svc.chatFeedPoke();
  await W.until(async () => { for (const d of [B, C]) { const r = await rowOf(d); if (!r || r.hostDeviceName !== 'A' || r.lines !== history.length) return false; } return true; }, 'B and C hold the chat hosted by A', 10_000);
  return { A, B, C };
}
const sameEverywhere = async (devs: Dev[], limit = 30_000): Promise<void> => { await W.until(async () => new Set(await Promise.all(devs.map(shown))).size === 1, 'every device shows the same thing', limit, 250); };

describe('host changes, through real services', () => {
  it('B takes over while A is offline; A returns and learns it; all three show the same host, and what A had not finished is a second version', async () => {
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
    // the reply A had not finished is not thrown away: it stays in A's copy, listed as a second version on every device
    for (const d of [A, B, C]) await W.until(async () => (await seconds(d)).some((t) => t.includes('half 3')), 'the unfinished reply is listed', 30_000, 250);
    // and the Resume card is told which copy to read, on every device
    for (const d of [A, B, C]) await W.until(async () => (await new MeshDevicesUi(d.svc).chatFacts())?.find((f) => f.chatId === CHAT)?.secondVersions?.some((v) => v.deviceName === 'A') === true, 'the card is told', 30_000, 250);
    // taking over a chat you already host is refused by name
    await expect(B.svc.takeOver(CHAT)).rejects.toThrow('already-host');
  }, 300_000);

  it('Resume conversation makes the other version a chat of its own, once, with its name, settings, lines and helper files; the original stops listing it', async () => {
    const { A, B, C } = await three([...done(1), ...done(2), ...unfinished(3)], { noSessions: true, projectIsHere: true });
    const helpers = path.join(path.dirname(fileOf(A)), SESSION, 'subagents'); fs.mkdirSync(helpers, { recursive: true });
    fs.writeFileSync(path.join(helpers, 'agent-1.jsonl'), `${JSON.stringify({ sessionId: SESSION, text: 'the helper did this' })}\n`);
    await A.svc.renameChat(CHAT, 'Garden plan'); await A.svc.flagChat(CHAT, 'priority', true); await A.svc.setSetting(CHAT, 'permissionMode', 'plan');
    // the original has a reply nobody has read and shows red
    await A.svc.setSetting(CHAT, 'unread', JSON.stringify({ kind: 'reply', at: 1000 })); await A.svc.setSetting(CHAT, 'waits', 'needs-you');
    A.carrier.setOnline(false);
    await B.svc.takeOver(CHAT, { reason: 'host-offline' });
    A.carrier.setOnline(true);
    await W.until(async () => (await rowOf(A))?.hostDevice === hexOf(B), 'A learns B took over', 30_000);
    await sameEverywhere([A, B, C]);
    const other = async (d: Dev) => (await new MeshDevicesUi(d.svc).chatFacts())?.find((f) => f.chatId === CHAT)?.secondVersions?.[0]?.version;
    for (const d of [A, B, C]) await W.until(async () => !!(await other(d)), 'listed', 60_000, 250);
    const version = (await other(A))!;
    const made = await A.svc.resumeVersion(CHAT, version);
    expect(made).toMatchObject({ ok: true, runtime: 'claude-code' });
    const chat = (made as { chat: string }).chat; const id = chat.split(':')[1];
    const file = fs.readdirSync(A.claudeDir, { recursive: true }).map(String).find((f) => f.endsWith(`${id}.jsonl`))!;
    const written = fs.readFileSync(path.join(A.claudeDir, file), 'utf8');
    expect(written).toContain('half 3'); expect(written).not.toContain(SESSION);
    expect(fs.readFileSync(path.join(A.claudeDir, path.dirname(file), id, 'subagents', 'agent-1.jsonl'), 'utf8')).toContain('the helper did this');
    for (const d of [A, B, C]) await W.until(async () => { const r = (await d.svc.chats()).find((x) => x.chatId === chat); return r?.title === 'Garden plan (version 2)' && r.lines >= 3; }, 'every device has the new chat', 90_000, 500);
    expect((await C.svc.chats()).find((x) => x.chatId === chat)?.flags.priority).toBe(true);
    expect((await C.svc.settingsOf(chat)).permissionMode).toBe('plan');
    // the new chat starts read and not red
    const made2 = (await A.svc.chats()).find((x) => x.chatId === chat)!;
    expect([made2.unread, made2.waits]).toEqual([undefined, undefined]);
    expect((await A.svc.chats()).find((x) => x.chatId === CHAT)?.unread).toBeDefined();
    for (const d of [A, B, C]) await W.until(async () => !(await other(d)), 'no longer listed', 60_000, 250);
    // the same press from a card on another device that is a moment behind opens the same chat, not a second one
    expect(await B.svc.resumeVersion(CHAT, version)).toMatchObject({ ok: true, chat });
  }, 300_000);
  it('the rest of a part-copy that was resumed turns up later: it is listed again, resumes as a new numbered chat with every line, and the first one is untouched', async () => {
    const { A, B, C } = await three([...done(1), ...done(2), ...unfinished(3)], { noSessions: true, projectIsHere: true });
    await A.svc.renameChat(CHAT, 'Garden plan');
    A.carrier.setOnline(false);
    await B.svc.takeOver(CHAT, { reason: 'host-offline' });
    A.carrier.setOnline(true);
    await W.until(async () => (await rowOf(A))?.hostDevice === hexOf(B), 'A learns B took over', 30_000);
    const listedOn = async (d: Dev) => (await new MeshDevicesUi(d.svc).chatFacts())?.find((f) => f.chatId === CHAT)?.secondVersions?.[0];
    await W.until(async () => !!(await listedOn(B)), 'listed', 60_000, 250);
    const version = (await listedOn(B))!.version;
    // A goes away holding more of it than anyone else has
    A.carrier.setOnline(false);
    fs.appendFileSync(fileOf(A), Buffer.concat(done(4)));
    await A.svc.chatFeedPoke(); await W.elapse(5_000, 500);
    const fileIn = (chat: string): string => fs.readFileSync(path.join(B.claudeDir, fs.readdirSync(B.claudeDir, { recursive: true }).map(String).find((f) => f.endsWith(`${chat.split(':')[1]}.jsonl`))!), 'utf8');
    const first = await B.svc.resumeVersion(CHAT, version) as { ok: true; chat: string };
    expect(first.ok).toBe(true);
    expect(fileIn(first.chat)).toContain('half 3'); expect(fileIn(first.chat)).not.toContain('question 4');
    const before = fileIn(first.chat);
    A.carrier.setOnline(true);
    for (const d of [B, C]) await W.until(async () => (await seconds(d)).some((t) => t.includes('question 4') && t.includes('half 3')) && !!(await listedOn(d)), 'the rest is listed', 90_000, 500);
    const second = await B.svc.resumeVersion(CHAT, version) as { ok: true; chat: string };
    expect(second.ok).toBe(true); expect(second.chat).not.toBe(first.chat);
    expect(fileIn(second.chat)).toContain('question 4'); expect(fileIn(second.chat)).toContain('half 3');
    expect(fileIn(first.chat)).toBe(before);
    expect((await B.svc.chats()).find((r) => r.chatId === second.chat)?.title).toBe('Garden plan (version 3)');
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
    await W.until(async () => { const b = await rowOf(B); return !!b && b.state === 'ok' && b.versions.length === 2; }, 'B settled with a second version', 60_000, 250);
    A.carrier.setOnline(true);
    await sameEverywhere([A, B, C], 90_000);
    const rows = await Promise.all([A, B, C].map(rowOf));
    expect(new Set(rows.map((r) => r!.hostDevice)).size).toBe(1);
    expect([hexOf(B), hexOf(C)]).toContain(rows[0]!.hostDevice);
    // the chat and the one line that lost, both readable, on every device
    for (const d of [A, B, C]) await W.until(async () => { const words = [await opened(d), ...(await seconds(d))]; return words.length === 2 && ['h10', 'h20'].every((w) => words.some((t) => t.includes(w))); }, 'both lines are listed', 60_000, 250);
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
    expect((await rowOf(A))!.needsContinue).toBe('unsettled');
    expect(await refused(A), 'a plain resume is refused while unsettled').toBe(true);
    await A.svc.takeOver(CHAT, { reason: 'host-offline', knowing: true });
    expect((await rowOf(A))!).toMatchObject({ state: 'ok', hostDevice: hexOf(A) });
    B = await W.boot('B');
    // C's line is shorter than the point A carried on from and differs from it: it is kept as a second version, whole, on every device, not counted as nothing lost
    const keptOfC = async (d: Dev): Promise<boolean> => (await seconds(d)).some((t) => ['h1', 'h2', 'h20'].every((w) => t.includes(w)));
    await W.until(async () => (await keptOfC(A)) && (await keptOfC(B)) && (await keptOfC(C)), 'the other line is a second version', 120_000, 500);
    await sameEverywhere([A, B, C], 90_000);
    expect((await rowOf(B))!.hostDevice).toBe(hexOf(A));
  }, 400_000);

  it('a later "Continue here" never brings back the line that lost, and every line that lost can still be read', async () => {
    const hist = [...done(1), ...done(2)];
    const { A, B, C } = await three(hist, { noSessions: true });
    A.carrier.setOnline(false); B.carrier.setOnline(false); C.carrier.setOnline(false);
    const mineOf = new Map<Dev, Buffer[]>([[B, [...hist, ...done(10)]], [C, [...hist, ...done(20)]]]);
    for (const d of [B, C]) { fs.writeFileSync(fileOf(d), Buffer.concat(mineOf.get(d)!)); await d.svc.chatFeedPoke(); await d.svc.takeOver(CHAT, { reason: 'host-offline', knowing: true }); }
    for (const d of [A, B, C]) d.carrier.setOnline(true);
    await W.until(async () => (await Promise.all([A, B, C].map(rowOf))).every((r) => r?.state === 'ok' && [hexOf(B), hexOf(C)].includes(r.hostDevice)), 'the two presses are settled', 90_000, 250);
    await sameEverywhere([A, B, C], 90_000);
    const [win, lose] = (await rowOf(A))!.hostDevice === hexOf(B) ? [B, C] : [C, B];
    const winWord = win === B ? 'h10' : 'h20'; const loseWord = lose === B ? 'h10' : 'h20';
    // the losing device's program was still running: it writes one more exchange before it closes, so its old line is now the longest
    fs.writeFileSync(fileOf(lose), Buffer.concat([...mineOf.get(lose)!, ...done(40)])); await lose.svc.chatFeedPoke();
    await W.until(async () => (await readable(A)).includes('h40'), 'A can read the closing lines', 30_000, 250);
    // the loser presses again and carries on from the winner's line
    await lose.svc.takeOver(CHAT, { reason: 'host-offline', knowing: true });
    await W.until(async () => (await rowOf(A))?.hostDevice === hexOf(lose) && (await opened(A)).includes(winWord), 'A shows the winner\'s words under the device that pressed again', 60_000, 250);
    await W.until(async () => (await opened(lose)).includes(winWord), 'that device holds the line it carries on', 60_000, 250);
    await W.stop(lose === B ? 'B' : 'C');
    await A.svc.takeOver(CHAT, { reason: 'host-offline', knowing: true });
    await W.until(async () => (await rowOf(A))?.hostDevice === hexOf(A), 'A has the chat', 30_000, 250);
    await W.until(async () => (await opened(A)).includes(winWord), 'A opens the line that was last shown', 30_000, 250);
    expect(await opened(A)).not.toContain(loseWord);
    expect(await opened(A)).not.toContain('h40');
    // every line that lost is in a second version the list names, whole, on both devices that are left
    for (const d of [A, win]) await W.until(async () => (await seconds(d)).some((t) => [loseWord, 'h40', 'h1', 'h2'].every((w) => t.includes(w))), 'the abandoned line is a second version', 60_000, 250);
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
    await W.until(async () => { const r = await rowOf(C); return !!r && r.state === 'ok' && r.versions.length === 2; }, 'C lists the host version and the old host\'s reply as a second version', 90_000, 250);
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
    await W.until(async () => (await readable(C)).includes('h3'), 'C holds the reply the taker never saw', 60_000, 250);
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
    // and the old host restarts
    await W.stop('A'); A = await W.boot('A');
    await sameEverywhere([A, B, C], 90_000);
    for (const d of [A, B, C]) expect((await rowOf(d))!.hostDevice).toBe(hexOf(B));
  }, 400_000);
});
