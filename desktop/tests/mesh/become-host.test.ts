// "Continue here", the data half, through REAL services (three devices, in-memory relay, virtual clock): after B takes a chat over from A, B holds a transcript the app's own runtime
// can resume, B's new lines reach every device as B's lines of the SAME chat, A's late lines are kept, and a kill at any disk step leaves the chat either not placed or whole.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cc, native as nativeFix } from './support/store/fixtures';
import { FaultFs, InjectedCrash } from './support/store/fault-fs';
import { realFs } from '../../src/main/mesh/store/fsio';
import type { BesideInfo } from '../../src/main/mesh/become-host';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); memo.clear(); });

const SESSION = '6a3f9d20-1b4c-4e8a-b5d7-2c9e0f1a7b44';
const CHAT = `claude-code:${SESSION}`;
type Dev = Awaited<ReturnType<ReturnType<typeof serviceWorld>['boot']>>;
const memo = new Map<string, Buffer[]>();
const once = (k: string, f: () => Buffer[]): Buffer[] => { if (!memo.has(k)) memo.set(k, f()); return memo.get(k) as Buffer[]; };
const done = (n: number): Buffer[] => once(`d${n}`, () => [cc.user(`question ${n}`, { sessionId: SESSION }), cc.block(`h${n}`, 'end_turn', 'text', { sessionId: SESSION }), cc.turnDuration()]);
const unfinished = (n: number): Buffer[] => once(`u${n}`, () => [cc.user(`half ${n}`, { sessionId: SESSION }), cc.block(`u${n}`, 'tool_use', 'tool_use', { sessionId: SESSION })]);
const fileOf = (d: Dev): string => { const dir = path.join(d.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true }); return path.join(dir, `${SESSION}.jsonl`); };
const rowOf = async (d: Dev) => (await d.svc.chats()).find((r) => r.chatId === CHAT);
const hexOf = (d: Dev): string => d.svc.status().deviceId;
const cat = (b: Buffer[]): Buffer => Buffer.concat(b);

async function three(history: Buffer[], extra: Parameters<ReturnType<typeof serviceWorld>['boot']>[1] = {}) {
  W = serviceWorld(['A', 'B', 'C']);
  const A = await W.boot('A'); const B = await W.boot('B', extra); const C = await W.boot('C');
  await A.svc.createSet(); await W.pair('A', 'B'); await W.pair('A', 'C');
  await W.until(() => [A, B, C].every((d) => d.svc.status().rosterCount >= 4), 'everyone knows everyone', 90_000);
  fs.writeFileSync(fileOf(A), cat(history));
  await A.svc.chatFeedPoke();
  await W.until(async () => { for (const d of [B, C]) { const r = await rowOf(d); if (!r || r.hostDeviceName !== 'A' || r.lines !== history.length) return false; } return true; }, 'B and C hold the chat hosted by A', 10_000);
  return { A, B, C };
}
/** The lines of the version a device wrote, as bytes. */
async function linesOf(on: Dev, writer: Dev): Promise<Buffer> {
  const r = (await rowOf(on))!; const v = r.versions.find((x) => x.writer === hexOf(writer));
  return v ? cat(await on.svc.chatLines(v.version, 0, v.lines)) : Buffer.alloc(0);
}

/** Is this text the start of some version the list names? (A copy that is only an older piece of another is not listed; its lines are in that one.) */
async function listedSomewhere(on: Dev, text: Buffer): Promise<boolean> {
  for (const v of (await rowOf(on))!.versions) if (cat(await on.svc.chatLines(v.version, 0, v.lines)).subarray(0, text.length).equals(text)) return true;
  return false;
}

describe('Continue here: the new host can carry the chat on', () => {
  it('B places the chat where the app resumes it (only up to the last finished reply), B\'s new lines reach A and C in the same chat, and the chat is listed once everywhere', async () => {
    const hist = [...done(1), ...done(2), ...unfinished(3)];
    const ready: string[] = [];
    const { A, B, C } = await three(hist, { onHostReady: (c) => ready.push(`${c.chat} ${c.outcome} ${c.lines}`) });
    expect(fs.existsSync(fileOf(B)), 'before taking over, B has no file of this chat').toBe(false);
    A.carrier.setOnline(false);
    await B.svc.takeOver(CHAT, { reason: 'host-offline' });
    // the file the app's own runtime would resume: the two finished exchanges and the question asked since, not the unfinished reply
    const st = B.svc.hostStatus(CHAT) as { outcome: string; lines: number };
    const N = st.lines;
    expect(st.outcome).toBe('placed');
    // the point is right after the person's last message: only the unfinished reply's line (the last of the history) is left behind
    expect(N).toBe(hist.length - 1);
    expect(fs.readFileSync(fileOf(B)).equals(cat(hist.slice(0, N)))).toBe(true);
    expect(ready).toEqual([`${CHAT} placed ${N}`]);
    expect(B.svc.hostStatus(CHAT)).toMatchObject({ outcome: 'placed', lines: N, child: true });
    // the runtime continues the chat: its new lines are written to the file; the mesh carries them as B's lines
    fs.appendFileSync(fileOf(B), cat(done(4)));
    await B.svc.chatFeedPoke();
    await W.until(async () => { for (const d of [B, C]) { const r = await rowOf(d); if (!r || !r.versions.some((v) => v.writer === hexOf(B) && v.lines === N + 3)) return false; } return true; }, 'B and C hold B\'s lines', 30_000);
    expect((await linesOf(C, B)).equals(cat([...hist.slice(0, N), ...done(4)]))).toBe(true);
    // the new host says where the chat stands after its first finished reply (design 5.4 "Summary"), once per finished reply
    const summaryOn = async (d: Dev) => (await (d.svc as unknown as { hostChange: { decision(c: string): Promise<{ control: { summary: { lines: number; replyEndLines: number } | null } }> } }).hostChange.decision(CHAT)).control.summary;
    await W.until(async () => (await summaryOn(C))?.lines === N + 3, 'C holds the new host\'s summary of the finished reply', 30_000);
    expect((await summaryOn(C))!.replyEndLines, 'it counts the reply the new host finished').toBeGreaterThanOrEqual(1);
    const before = (await B.svc.chats()).length; void before;
    A.carrier.setOnline(true);
    await W.until(async () => { const r = await rowOf(A); return !!r && r.hostDevice === hexOf(B) && r.versions.some((v) => v.writer === hexOf(B) && v.lines === N + 3); }, 'A learns B is host and holds B\'s lines', 60_000);
    for (const d of [A, B, C]) {
      const rows = (await d.svc.chats()).filter((r) => r.chatId === CHAT);
      expect(rows.length, 'one chat in the list').toBe(1);
      expect(rows[0].hostDeviceName).toBe('B');
    }
    // A's own lines were never touched
    expect((await linesOf(A, A)).equals(cat(hist))).toBe(true);
    // B's lines were written ONCE: the file and B's version have the same number of lines (no second root version from the placed file)
    expect((await rowOf(B))!.versions.filter((v) => v.writer === hexOf(B)).length).toBe(1);
  }, 300_000);

  it('A\'s late lines after the takeover are kept (nothing lost) and the chat is still one chat; a restart of B keeps writing into the same version', async () => {
    const hist2 = [...done(1), ...done(2)];
    const { A, B, C } = await three(hist2);
    A.carrier.setOnline(false);
    await B.svc.takeOver(CHAT, { reason: 'host-offline' });
    const N = (B.svc.hostStatus(CHAT) as { lines: number }).lines;
    fs.appendFileSync(fileOf(B), cat(done(4)));
    await B.svc.chatFeedPoke();
    // A kept running while it was cut off and finished another reply
    fs.appendFileSync(fileOf(A), cat(done(5))); await A.svc.chatFeedPoke();
    A.carrier.setOnline(true);
    await W.until(async () => { for (const d of [A, B, C]) { const r = await rowOf(d); if (!r || r.hostDevice !== hexOf(B) || !r.versions.some((v) => v.writer === hexOf(A) && v.lines === 9)) return false; } return true; }, 'everyone holds A\'s late reply and knows B hosts', 90_000);
    for (const d of [A, B, C]) {
      expect((await linesOf(d, A)).equals(cat([...hist2, ...done(5)])), `${d.name} holds every one of A's lines`).toBe(true);
      expect((await linesOf(d, B)).equals(cat([...hist2.slice(0, N), ...done(4)])), `${d.name} holds every one of B's lines`).toBe(true);
      expect((await d.svc.chats()).filter((r) => r.chatId === CHAT).length).toBe(1);
    }
    // B restarts, the runtime writes more: still the same version of B's (no new root version, no repeated line)
    await W.stop('B'); const B2 = await W.boot('B');
    fs.appendFileSync(fileOf(B2), cat(done(6))); await B2.svc.chatFeedPoke();
    await W.until(async () => (await linesOf(C, B)).equals(cat([...hist2.slice(0, N), ...done(4), ...done(6)])), 'C holds B\'s lines after B restarted', 60_000);
    expect((await rowOf(B2))!.versions.filter((v) => v.writer === hexOf(B2)).length).toBe(1);
  }, 400_000);

  // the two devices keep the same project in different folders, and each runtime only looks under its own
  it.each(['claude-code', 'native'] as const)('%s: the chat is placed under THIS device\'s folder for the project, not the folder the other device wrote', async (runtime) => {
    const id = SESSION; const chat = `${runtime}:${id}`;
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => [A, B].every((d) => d.svc.status().rosterCount >= 3), 'both know both', 60_000);
    vi.spyOn(B.svc.projectOwner, 'localProjectFolder').mockImplementation(async (r) => (r === '/synthetic/project' ? '/elsewhere/project' : r));
    const lines = runtime === 'native' ? [Buffer.from(`${JSON.stringify({ v: 1, sessionId: id, cwd: '/synthetic/project', createdAt: 1 })}\n`), nativeFix.user('question'), nativeFix.complete()] : done(1);
    const root = (d: Dev): string => (runtime === 'native' ? d.nativeDir : d.claudeDir);
    fs.mkdirSync(path.join(root(A), '-synthetic-project'), { recursive: true });
    fs.writeFileSync(path.join(root(A), '-synthetic-project', `${id}.jsonl`), cat(lines));
    await A.svc.chatFeedPoke();
    await W.until(async () => (await B.svc.chats()).some((r) => r.chatId === chat && r.lines === lines.length), 'B holds the chat', 20_000);
    A.carrier.setOnline(false);
    await B.svc.takeOver(chat, { reason: 'host-offline' });
    const st = B.svc.hostStatus(chat) as { outcome: string; file: string };
    expect(st.outcome).toBe('placed');
    expect(path.dirname(st.file)).toBe(path.join(root(B), '-elsewhere-project'));
  }, 300_000);

  // a native record names its chat in its first line: under a new file name the app cannot read it, so there is no "beside" for it
  it('native: a differing file of the same chat is kept aside and the record is replaced where the app reads it, not placed under a new name', async () => {
    const chat = `native:${SESSION}`;
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A'); const B = await W.boot('B', { chatInUse: () => false });
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => [A, B].every((d) => d.svc.status().rosterCount >= 3), 'both know both', 60_000);
    const header = Buffer.from(`${JSON.stringify({ v: 1, sessionId: SESSION, cwd: '/synthetic/project', createdAt: 1 })}\n`);
    const lines = [header, nativeFix.user('question'), nativeFix.complete()];
    const file = (d: Dev): string => { const dir = path.join(d.nativeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true }); return path.join(dir, `${SESSION}.jsonl`); };
    fs.writeFileSync(file(A), cat(lines)); await A.svc.chatFeedPoke();
    await W.until(async () => (await B.svc.chats()).some((r) => r.chatId === chat && r.lines === 3), 'B holds the chat', 20_000);
    A.carrier.setOnline(false);
    const other = cat([header, nativeFix.user('something said only here'), nativeFix.complete()]);
    fs.writeFileSync(file(B), other); await B.svc.chatFeedPoke();
    await B.svc.takeOver(chat, { reason: 'host-offline' });
    const st = B.svc.hostStatus(chat) as { outcome: string; file: string; beside?: BesideInfo };
    expect(st).toMatchObject({ outcome: 'placed', file: file(B) });
    expect(st.beside).toBeUndefined();
    expect(fs.readFileSync(file(B)).equals(cat(lines))).toBe(true);
    expect(fs.readdirSync(path.dirname(file(B))), 'no second file').toEqual([`${SESSION}.jsonl`]);
    // what was here is still a version of the chat, and the replaced record does not grow versions of its own
    await B.svc.chatFeedPoke(); await B.svc.chatFeedPoke();
    const versions = (await B.svc.chats()).find((r) => r.chatId === chat)!.versions;
    const texts = await Promise.all(versions.map(async (v) => cat(await B.svc.chatLines(v.version, 0, v.lines)).toString()));
    expect(texts.some((t) => t.includes('something said only here'))).toBe(true);
    expect(versions.length).toBeLessThanOrEqual(2);
  }, 300_000);

  it('a file the device already has is never overwritten: its own longer work stays, an unrelated file stays, a shorter copy of the chat is extended', async () => {
    const hist = [...done(1), ...done(2)];
    const { A, B } = await three(hist);
    // B already continued the chat by itself before it took over: its file reaches the takeover point and has more
    fs.writeFileSync(fileOf(B), cat([...hist, ...done(8)]));
    A.carrier.setOnline(false);
    await B.svc.takeOver(CHAT, { reason: 'no-connection' });
    expect(B.svc.hostStatus(CHAT)).toMatchObject({ outcome: 'kept-own-file', why: 'reaches-takeover-point' });
    expect(fs.readFileSync(fileOf(B)).equals(cat([...hist, ...done(8)]))).toBe(true);
  }, 300_000);

  it('a shorter older copy of the chat on this device is extended to the takeover point (no session open)', async () => {
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A'); const B = await W.boot('B', { chatInUse: () => false });
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => [A, B].every((d) => d.svc.status().rosterCount >= 3), 'both know both', 60_000);
    fs.writeFileSync(fileOf(A), cat([...done(1), ...done(2), ...done(3)]));
    await A.svc.chatFeedPoke();
    await W.until(async () => (await rowOf(B))?.lines === 9, 'B holds nine lines', 20_000);
    A.carrier.setOnline(false);
    // B's file is an older, shorter copy: the first exchange only (it is a start of the chat)
    fs.writeFileSync(fileOf(B), cat(done(1)));
    await B.svc.takeOver(CHAT, { reason: 'host-offline' });
    const N4 = (B.svc.hostStatus(CHAT) as { outcome: string; lines: number });
    expect(N4.outcome).toBe('placed'); expect(N4.lines).toBeGreaterThan(3);
    expect(fs.readFileSync(fileOf(B)).equals(cat([...done(1), ...done(2), ...done(3)].slice(0, N4.lines)))).toBe(true);
  }, 300_000);

  it('a different file with the chat\'s name is never replaced or changed: the chat is placed BESIDE it under a fresh session id, reported, and the app is told', async () => {
    const hist = [...done(1), ...done(2)];
    const ready: Array<{ file: string; beside?: BesideInfo }> = [];
    const { A, B } = await three(hist, { onHostReady: (c) => ready.push({ file: c.file, beside: c.beside }) });
    const other = cat([cc.user('something else entirely', { sessionId: SESSION })]);
    fs.writeFileSync(fileOf(B), other);
    A.carrier.setOnline(false);
    await B.svc.takeOver(CHAT, { reason: 'host-offline' });
    const st = B.svc.hostStatus(CHAT) as { outcome: string; file: string; lines: number; beside?: BesideInfo };
    expect(st.outcome).toBe('placed'); expect(st.beside).toBeDefined();
    expect(st.beside!.keptFile).toBe(fileOf(B));
    expect(path.basename(st.file)).toBe(`${st.beside!.sessionId}.jsonl`);
    expect(st.beside!.sessionId).not.toBe(SESSION);
    // the placed file's name differs from the id inside its lines, and the report says so with the lines' own id (whether the assistant resumes such a file is a dev-instance trial)
    expect(st.beside).toMatchObject({ nameDiffersFromLines: true, lineSessionId: SESSION });
    expect(ready[0].beside).toMatchObject({ nameDiffersFromLines: true, lineSessionId: SESSION });
    expect(fs.readFileSync(fileOf(B)).equals(other), 'the old file is byte for byte as it was').toBe(true);
    expect(fs.readFileSync(st.file).equals(cat(hist.slice(0, st.lines))), 'the chat as it stands at the takeover point').toBe(true);
    expect(ready.map((r) => r.beside?.sessionId)).toEqual([st.beside!.sessionId]);
    // the runtime continues in the fresh-id file: its lines reach the others as B's lines of the SAME chat, once
    fs.appendFileSync(st.file, cat(done(4))); await B.svc.chatFeedPoke();
    await W.until(async () => { const r = await rowOf(B); return !!r && r.versions.filter((v) => v.writer === hexOf(B)).some((v) => v.lines === st.lines + 3); }, 'B holds its new lines', 30_000);
    expect((await B.svc.chats()).filter((r) => r.chatId === CHAT).length, 'one chat').toBe(1);
    expect((await B.svc.chats()).some((r) => r.chatId.includes(st.beside!.sessionId)), 'the fresh id is not a chat of its own').toBe(false);
    expect(fs.readFileSync(fileOf(B)).equals(other)).toBe(true);
  }, 300_000);

  // two-computer run 10: A runs the chat, it moves to B (B writes), back to A (A resumes in a NEW file, beside its older one, and writes more), then to B again. B resumed its own stale file and the conversation
  // went on without A's newest turns.
  it('A -> B -> A -> B: B resumes a file holding every line A wrote since, never its own shorter, older file', async () => {
    const { A, B } = await three([...done(1), ...done(2)], { chatInUse: () => false });
    await A.svc.chatFeedPoke();
    await B.svc.takeOver(CHAT, { reason: 'chip' });
    fs.appendFileSync(fileOf(B), cat(done(3))); await B.svc.chatFeedPoke();
    const bOld = fs.readFileSync(fileOf(B));
    await W.until(async () => (await rowOf(A))!.versions.some((v) => v.writer === hexOf(B) && v.lines >= bOld.toString().split('\n').length - 1), 'A holds B\'s lines', 30_000);
    await A.svc.takeOver(CHAT, { reason: 'chip' });
    const aSt = A.svc.hostStatus(CHAT) as { outcome: string; file: string };
    fs.appendFileSync(aSt.file, cat(done(4))); fs.appendFileSync(aSt.file, cat(done(5))); await A.svc.chatFeedPoke();
    const aNow = fs.readFileSync(aSt.file); const aLines = aNow.toString().split('\n').length - 1;
    expect(aLines, 'A has more than B ever had').toBeGreaterThan(bOld.toString().split('\n').length - 1);
    await W.until(async () => (await rowOf(B))!.versions.some((v) => v.writer === hexOf(A) && v.lines >= aLines), 'B holds all of A\'s lines', 60_000);
    await B.svc.takeOver(CHAT, { reason: 'chip' });
    const st = B.svc.hostStatus(CHAT) as { outcome: string; file: string; lines?: number };
    const resumed = fs.readFileSync(st.file).toString();
    expect(resumed, `B resumes (${st.outcome}) a file that holds A's newest turns`).toContain('question 5');
    expect(resumed, 'and the reply to it (the takeover point is a finished reply, so only a trailing timing line may stay behind)').toContain('"id":"h5"');
    expect(resumed.split('\n').length - 1).toBeGreaterThanOrEqual(aLines - 1);
  }, 600_000);
  // two-computer run 11: the host (B) held two versions of the chat: the one its takeover made (shorter) and a longer one its runtime's file made (the file was no longer a pure extension, so the feed started a new version).
  // The next taker took the point from the takeover's copy, which was the SHORTER one, and resumed without B's newest turns.
  it('the point comes from the host\'s newest (longest) version even when its takeover made a shorter one', async () => {
    const { A, B } = await three([...done(1), ...done(2)], { chatInUse: () => false });
    await B.svc.takeOver(CHAT, { reason: 'chip' });
    fs.appendFileSync(fileOf(B), cat(done(3))); await B.svc.chatFeedPoke();
    const mid = fs.readFileSync(fileOf(B));
    // the runtime rewrites a line in the middle of the file and goes on: not a pure extension any more, so the feed makes a new, longer version of the chat
    fs.writeFileSync(fileOf(B), Buffer.concat([Buffer.from(mid.toString().replace('question 1', 'question 1 (edited)')), cat(done(5))]));
    await B.svc.chatFeedPoke();
    const bNow = fs.readFileSync(fileOf(B)); const bLines = bNow.toString().split('\n').length - 1;
    await W.until(async () => (await rowOf(A))!.versions.some((v) => v.writer === hexOf(B) && v.lines >= bLines), 'A holds B\'s longest version', 60_000);
    expect((await rowOf(A))!.versions.filter((v) => v.writer === hexOf(B)).length, 'B holds more than one version').toBeGreaterThan(1);
    await A.svc.takeOver(CHAT, { reason: 'chip' });
    const st = A.svc.hostStatus(CHAT) as { outcome: string; file: string };
    expect(fs.readFileSync(st.file).toString(), `A resumes (${st.outcome}) a file holding B's newest turn`).toContain('question 5');
  }, 600_000);
  it('A -> B -> C -> B: B comes back and resumes a file that contains C\'s reply; its older file keeps every byte', async () => {
    const { A, B, C } = await three([...done(1), ...done(2)], { chatInUse: () => false });
    A.carrier.setOnline(false);
    await B.svc.takeOver(CHAT, { reason: 'host-offline' });
    fs.appendFileSync(fileOf(B), cat(done(4))); await B.svc.chatFeedPoke();
    const bOld = fs.readFileSync(fileOf(B));
    await W.until(async () => (await rowOf(C))!.versions.some((v) => v.writer === hexOf(B) && v.lines >= bOld.toString().split('\n').length - 1), 'C holds B\'s lines', 30_000);
    await C.svc.takeOver(CHAT, { reason: 'chip' });
    fs.appendFileSync(fileOf(C), cat(done(6))); await C.svc.chatFeedPoke();
    await W.until(async () => (await rowOf(B))!.versions.some((v) => v.writer === hexOf(C) && v.lines >= 3), 'B holds C\'s lines', 30_000);
    await B.svc.takeOver(CHAT, { reason: 'chip' });
    const st = B.svc.hostStatus(CHAT) as { outcome: string; file: string; beside?: { sessionId: string } };
    expect(st.outcome).toBe('placed'); expect(st.beside, 'the old file does not reach the new takeover point, so the chat goes beside it').toBeDefined();
    expect(fs.readFileSync(fileOf(B)).equals(bOld), 'B\'s older file is byte for byte as it was').toBe(true);
    const placed = fs.readFileSync(st.file).toString();
    expect(placed, 'the file B resumes contains C\'s reply').toContain('question 6');
    fs.appendFileSync(st.file, cat(done(7))); await B.svc.chatFeedPoke();
    await W.until(async () => (await rowOf(C))!.versions.some((v) => v.writer === hexOf(B) && v.lines === placed.split('\n').length - 1 + 3), 'C holds B\'s new lines after coming back', 60_000);
    for (const d of [A, B, C]) expect((await d.svc.chats()).filter((r) => r.chatId === CHAT).length).toBe(1);
  }, 600_000);

  it('a read-only file, and a file that ends in a half line, are never replaced even when everything before is the start of the chat: the chat goes beside them', async () => {
    for (const kind of ['read-only', 'torn'] as const) {
      const { B } = await olderCopy({ chatInUse: () => false });
      const f = fileOf(B);
      if (kind === 'read-only') fs.chmodSync(f, 0o444); else fs.appendFileSync(f, Buffer.from('{"type":"user","half'));
      const before = fs.readFileSync(f);
      await B.svc.takeOver(CHAT, { reason: 'host-offline' });
      const st = B.svc.hostStatus(CHAT) as { outcome: string; file: string; beside?: unknown };
      expect(st.outcome, kind).toBe('placed'); expect(st.beside, kind).toBeDefined();
      expect(fs.readFileSync(f).equals(before), `${kind}: the file is as it was`).toBe(true);
      expect(st.file).not.toBe(f);
      await W.stopAll(); memo.clear();
    }
  }, 300_000);

  it('TWO takeovers at once (B and C tap together): every device ends with the same single host, nobody loses a line, and the loser\'s file is its own or a correct fresh-id one', async () => {
    const hist = [...done(1), ...done(2)];
    const { bindMeshHost } = await import('../../src/main/mesh/watch/app-bridge');
    bindMeshHost({ sessionIdForChat: () => null, chatIdForSession: () => null, open: async () => null, call: async () => null });   // the app says no session of this chat is open anywhere
    try {
    const { A, B, C } = await three(hist);
    A.carrier.setOnline(false); B.carrier.setOnline(false); C.carrier.setOnline(false);
    fs.writeFileSync(fileOf(C), cat(done(1)));                 // C holds an older, shorter copy (it may be extended)
    const cBefore = fs.readFileSync(fileOf(C));
    await Promise.all([B.svc.takeOver(CHAT, { reason: 'no-connection' }), C.svc.takeOver(CHAT, { reason: 'no-connection' })]);
    const stB = B.svc.hostStatus(CHAT) as { file: string; lines: number }; const stC = C.svc.hostStatus(CHAT) as { outcome: string; file: string; lines: number };
    fs.appendFileSync(stB.file, cat(done(10))); fs.appendFileSync(stC.file, cat(done(20)));
    await B.svc.chatFeedPoke(); await C.svc.chatFeedPoke();
    B.carrier.setOnline(true); C.carrier.setOnline(true); A.carrier.setOnline(true);
    await W.until(async () => { const rows = await Promise.all([A, B, C].map(rowOf)); return rows.every((r) => !!r && r.state === 'ok') && new Set(rows.map((r) => r!.hostDevice)).size === 1; }, 'one host on every device', 120_000, 500);
    const rows = await Promise.all([A, B, C].map(rowOf));
    expect([hexOf(B), hexOf(C)]).toContain(rows[0]!.hostDevice);
    // nothing lost: every device holds every line of A, of B and of C
    for (const d of [A, B, C]) {
      expect(await listedSomewhere(d, cat(hist.slice(0, -1))), `${d.name} holds A's lines (the closing timing line aside)`).toBe(true);
      expect((await linesOf(d, B)).toString()).toContain('question 10');
      expect((await linesOf(d, C)).toString()).toContain('question 20');
    }
    // C's older file was either extended (it was a start of the chat) or left as it was with the chat beside it; never altered otherwise
    const cNow = fs.readFileSync(fileOf(C));
    expect(cNow.subarray(0, cBefore.length).equals(cBefore), 'every byte C\'s older file had is still there, in place').toBe(true);
    } finally { bindMeshHost(null); }
  }, 600_000);

  it('with the mesh chat feed not running nothing is placed (no folders to write into)', async () => {
    // (covered by the guard in placeIfHost: no chat folders, no step) — the takeover itself still works
    const { A, B } = await three([...done(1)], { chatRoots: [] });
    A.carrier.setOnline(false);
    await B.svc.takeOver(CHAT, { reason: 'host-offline' });
    expect(B.svc.hostStatus(CHAT)).toBeNull();
    expect(fs.existsSync(fileOf(B))).toBe(false);
  }, 300_000);
});

/** Two devices; A hosts nine lines, B holds them and has an OLDER, shorter file of the chat (the first exchange). */
async function olderCopy(extra: Parameters<ReturnType<typeof serviceWorld>['boot']>[1]) {
  W = serviceWorld(['A', 'B']);
  const A = await W.boot('A'); const B = await W.boot('B', extra);
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => [A, B].every((d) => d.svc.status().rosterCount >= 3), 'both know both', 60_000);
  fs.writeFileSync(fileOf(A), cat([...done(1), ...done(2), ...done(3)]));
  await A.svc.chatFeedPoke();
  await W.until(async () => (await rowOf(B))?.lines === 9, 'B holds nine lines', 20_000);
  A.carrier.setOnline(false);
  fs.writeFileSync(fileOf(B), cat(done(1)));
  return { A, B };
}

describe('Continue here: the app\'s own chat file is replaced only when it is certainly safe', () => {
  // a built-in chat's record has no "beside": while it may not be written, this device keeps following its older one
  it('while the taken-over lines cannot be placed, also after a restart, a move never hands over this device\'s older record', async () => {
    const chat = `native:${SESSION}`;
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A'); const B = await W.boot('B', { chatInUse: () => false });
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => [A, B].every((d) => d.svc.status().rosterCount >= 3), 'both know both', 60_000);
    const header = Buffer.from(`${JSON.stringify({ v: 1, sessionId: SESSION, cwd: '/synthetic/project', createdAt: 1 })}\n`);
    const file = (d: Dev): string => { const dir = path.join(d.nativeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true }); return path.join(dir, `${SESSION}.jsonl`); };
    fs.writeFileSync(file(A), cat([header, nativeFix.user('the newer question'), nativeFix.complete()])); await A.svc.chatFeedPoke();
    await W.until(async () => (await B.svc.chats()).some((r) => r.chatId === chat && r.lines === 3), 'B holds the chat', 20_000);
    A.carrier.setOnline(false);
    fs.writeFileSync(file(B), cat([header, nativeFix.user('something said only here'), nativeFix.complete()])); await B.svc.chatFeedPoke();
    fs.chmodSync(file(B), 0o444);
    await B.svc.takeOver(chat, { reason: 'host-offline' });
    expect(B.svc.hostStatus(chat)).toMatchObject({ outcome: 'waiting' });
    await B.svc.stop();
    const again = await W.boot('B', { chatInUse: () => false });
    type Named = { lines: number; v: string } | null;
    const svc = again.svc.chatOwner as unknown as { handOverCopy(c: string): Promise<Named>; hostChange: { named(c: string, e: string): Promise<unknown> } };
    const text = async (n: Named): Promise<string> => (n ? cat(await again.svc.chatLines(n.v, 0, n.lines)).toString() : '');
    expect(await text(await svc.handOverCopy(chat)), 'what would be handed over').toContain('the newer question');
    // the named lines not being here is answered "nothing to name yet", and only until they are
    const gone = vi.spyOn(svc.hostChange, 'named').mockResolvedValue(undefined);
    expect(await svc.handOverCopy(chat)).toBeNull();
    gone.mockRestore();
    expect(await text(await svc.handOverCopy(chat))).toContain('the newer question');
  }, 300_000);

  it('a file a session has open is never replaced, even when it is a proven start of the chat: placement waits by name and goes ahead once the session closes', async () => {
    const open = { on: true };
    const { B } = await olderCopy({ chatInUse: () => open.on });
    await B.svc.takeOver(CHAT, { reason: 'host-offline' });
    expect(B.svc.hostStatus(CHAT)).toMatchObject({ outcome: 'waiting' });
    expect(fs.readFileSync(fileOf(B)).equals(cat(done(1))), 'the open file is untouched').toBe(true);
    await W.elapse(60_000);
    expect(fs.readFileSync(fileOf(B)).equals(cat(done(1))), 'still untouched while it stays open').toBe(true);
    open.on = false;                                   // the session closes
    await W.until(() => B.svc.hostStatus(CHAT)?.outcome === 'placed', 'placed after the session closed', 120_000, 1_000);
    const N = (B.svc.hostStatus(CHAT) as { lines: number }).lines;
    expect(fs.readFileSync(fileOf(B)).equals(cat([...done(1), ...done(2), ...done(3)].slice(0, N)))).toBe(true);
  }, 300_000);

  it('FAILS CLOSED: with no app bridge bound the mesh cannot tell whether a session has the file open, so it waits by name and replaces nothing; once the app says no session has it, it goes ahead', async () => {
    const { bindMeshHost, meshHost } = await import('../../src/main/mesh/watch/app-bridge');
    expect(meshHost(), 'no app bridge in this test process').toBeNull();
    const { B } = await olderCopy({});                                      // (no chatInUse seam: the default answer is used)
    await B.svc.takeOver(CHAT, { reason: 'host-offline' });
    expect(B.svc.hostStatus(CHAT)).toMatchObject({ outcome: 'waiting' });
    expect((B.svc.hostStatus(CHAT) as { why: string }).why).toMatch(/open on this device/);
    await W.elapse(60_000);
    expect(fs.readFileSync(fileOf(B)).equals(cat(done(1))), 'the file is untouched while the answer is unknown').toBe(true);
    try {
      bindMeshHost({ sessionIdForChat: () => null, chatIdForSession: () => null, open: async () => null, call: async () => null });
      await W.until(() => B.svc.hostStatus(CHAT)?.outcome === 'placed', 'placed once the app answers "not open"', 120_000, 1_000);
    } finally { bindMeshHost(null); }
  }, 300_000);

  it('while the chat cannot be written into its file, the app\'s own resume is refused; once it can, the resume goes ahead on the whole text', async () => {
    let target = ''; let refuse = true;
    const door = { ...realFs, async rename(a: string, b: string) { if (refuse && target && path.dirname(b) === path.dirname(target)) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }); return realFs.rename(a, b); } };
    const { B } = await olderCopy({ chatFs: door, chatInUse: () => false });
    target = fileOf(B);
    await B.svc.takeOver(CHAT, { reason: 'host-offline' });
    await expect(B.svc.restoreBeforeStart(CHAT)).rejects.toThrow('mesh-chat-arriving');
    expect(fs.readFileSync(target).equals(cat(done(1))), 'the older file is untouched').toBe(true);
    refuse = false;
    await B.svc.restoreBeforeStart(CHAT);
    expect(fs.readFileSync(target).length, 'the whole text is there when the program starts').toBeGreaterThan(cat(done(1)).length);
  }, 300_000);

  it('on a full disk the resume says so instead', async () => {
    let target = '';
    const door = { ...realFs, async rename(a: string, b: string) { if (target && path.dirname(b) === path.dirname(target)) throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); return realFs.rename(a, b); } };
    const { B } = await olderCopy({ chatFs: door, chatInUse: () => false });
    target = fileOf(B);
    await B.svc.takeOver(CHAT, { reason: 'host-offline' });
    await expect(B.svc.restoreBeforeStart(CHAT)).rejects.toThrow('Not enough room.');
  }, 300_000);

  it('a device removed while its chat could not be written is not held back: it goes on alone', async () => {
    let target = '';
    const door = { ...realFs, async rename(a: string, b: string) { if (target && path.dirname(b) === path.dirname(target)) throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }); return realFs.rename(a, b); } };
    const { A, B } = await olderCopy({ chatFs: door, chatInUse: () => false });
    target = fileOf(B); A.carrier.setOnline(true);
    await B.svc.takeOver(CHAT, { reason: 'host-offline' });
    await expect(B.svc.restoreBeforeStart(CHAT)).rejects.toThrow('mesh-chat-arriving');
    await A.svc.removeDevice(hexOf(B));
    await W.until(() => B.svc.removedHere(), 'B hears it was removed', 60_000, 250);
    // it leaves that group (pairing again starts with this): nothing is remembered from it
    await B.svc.forgetRemovedSet();
    await B.svc.restoreBeforeStart(CHAT);
  }, 300_000);

  it('a file that GREW between the check and the swap is not replaced (the proof is taken again right before the rename), and nothing the app wrote is lost', async () => {
    let target = ''; let grown = false; const extra = cat(done(7));
    // the file door appends to the old file while the new one is being finished (after the first check, before the last)
    const door = { ...realFs, async open(p: string, o: { create: boolean }) { const f = await realFs.open(p, o); if (!p.includes('.tmp-')) return f; return { ...f, write: f.write.bind(f), read: f.read.bind(f), size: f.size.bind(f), truncate: f.truncate.bind(f), close: f.close.bind(f), async sync() { if (!grown && target) { grown = true; fs.appendFileSync(target, extra); } await f.sync(); } }; } };
    const { B } = await olderCopy({ chatFs: door, chatInUse: () => false });
    target = fileOf(B);
    await B.svc.takeOver(CHAT, { reason: 'host-offline' });
    expect(grown, 'the file grew during the placement').toBe(true);
    // (the refusal was looked at again at once by the control-change pass: the file now holds a line that is not part of the chat, so the chat is placed beside it)
    expect(fs.readFileSync(target).equals(cat([...done(1), extra])), 'the app\'s file keeps every byte it had, including the late ones').toBe(true);
    expect(fs.readdirSync(path.dirname(target)).filter((n) => !n.endsWith('.jsonl')), 'the temporary file was removed').toEqual([]);
    await W.until(() => B.svc.hostStatus(CHAT)?.outcome === 'placed', 're-evaluated: the chat goes beside it', 120_000, 1_000);
    expect(B.svc.hostStatus(CHAT)).toMatchObject({ outcome: 'placed', beside: { keptFile: target } });
    expect(fs.readFileSync(target).equals(cat([...done(1), extra]))).toBe(true);
  }, 300_000);
});

describe('Continue here: after a restart the feed never reads a chat whose placement is unfinished before that placement is recovered and bound', () => {
  it('a takeover whose placement was killed at its first step, restarted with the placement held: the older file is not read as the chat\'s file meanwhile, and B ends with ONE version of its own lines', async () => {
    const hist = [...done(1), ...done(2)];
    const other = cat([cc.user('something else entirely', { sessionId: SESSION })]);
    const ffs = new FaultFs(1_000_000, {});
    const { A, B } = await three(hist, { chatFs: ffs, chatInUse: () => false });
    fs.writeFileSync(fileOf(B), other); A.carrier.setOnline(false);
    (ffs as unknown as { failAt: number }).failAt = ffs.ops + 1;
    await B.svc.takeOver(CHAT, { reason: 'host-offline' }).catch((e) => { if (!(e instanceof InjectedCrash)) throw e; });
    expect(ffs.crashed).toBe(true);
    await W.stop('B');
    // the placement is held at its first disk step while the device starts
    let release: () => void = () => undefined; const gate = new Promise<void>((r) => { release = r; });
    const door = { ...realFs, async mkdir(p: string) { await gate; return realFs.mkdir(p); } };
    const B2 = await W.boot('B', { chatFs: door, chatInUse: () => false });
    let polled = false; const poke = B2.svc.chatFeedPoke().then(() => { polled = true; });
    // settle: a NEGATIVE assertion follows (nothing happened while the placement is held), so a short real wait is the honest way to give a wrongly-started feed time to act
    await new Promise((r) => setTimeout(r, 400));
    expect(polled, 'the feed has not looked at anything while the placement is unfinished').toBe(false);
    expect(((await rowOf(B2))?.versions ?? []).filter((v) => v.writer === hexOf(B2)), 'no version of B\'s own was made from the older file').toEqual([]);
    release(); await poke;
    await W.until(() => B2.svc.hostStatus(CHAT)?.outcome === 'placed', 'placed once released', 60_000, 250);
    const st = B2.svc.hostStatus(CHAT) as { file: string; lines: number };
    fs.appendFileSync(st.file, cat(done(4))); await B2.svc.chatFeedPoke();
    await W.until(async () => { const r = await rowOf(B2); return !!r && r.versions.some((v) => v.writer === hexOf(B2) && v.lines === st.lines + 3); }, 'B\'s lines arrive', 60_000, 250);
    expect((await rowOf(B2))!.versions.filter((v) => v.writer === hexOf(B2)).length, 'one version of B\'s lines').toBe(1);
    expect(fs.readFileSync(fileOf(B2)).equals(other)).toBe(true);
  }, 300_000);
});

describe('Continue here: a kill at every disk step of placing the chat BESIDE an older file', () => {
  it('the older file is byte for byte as it was at every kill; the new file is absent or whole; after a restart there is exactly one fresh-id file and B\'s lines go into one version', async () => {
    const hist = [...done(1), ...done(2)];
    const other = cat([cc.user('something else entirely', { sessionId: SESSION })]);
    const build = async (ffs: FaultFs) => {
      const r = await three(hist, { chatFs: ffs, chatInUse: () => false });
      fs.writeFileSync(fileOf(r.B), other); r.A.carrier.setOnline(false);
      return r;
    };
    let total = 0;
    { const probe = new FaultFs(1_000_000, {}); const { B } = await build(probe); const b = probe.ops; await B.svc.takeOver(CHAT, { reason: 'host-offline' }); total = probe.ops - b; await W.stopAll(); memo.clear(); }
    expect(total).toBeGreaterThan(5);
    for (let k = 1; k <= total + 1; k++) for (const tear of [false, true]) {
      const ffs = new FaultFs(1_000_000, { tear });
      const { B } = await build(ffs);
      (ffs as unknown as { failAt: number }).failAt = ffs.ops + k;
      await B.svc.takeOver(CHAT, { reason: 'host-offline' }).catch((e) => { if (!(e instanceof InjectedCrash)) throw e; });
      expect(ffs.crashed, `kill ${k}: the kill happened`).toBe(k <= total);
      const dir = path.dirname(fileOf(B));
      const fresh = (): string[] => fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl') && n !== `${SESSION}.jsonl`);
      expect(fs.readFileSync(fileOf(B)).equals(other), `kill ${k}${tear ? ' torn' : ''}: the older file is untouched`).toBe(true);
      for (const n of fresh()) { const b = fs.readFileSync(path.join(dir, n)); expect([...Array(hist.length + 1).keys()].some((c) => cat(hist.slice(0, c)).equals(b)), `kill ${k}: a fresh-id file is whole`).toBe(true); }
      await W.stop('B'); const B2 = await W.boot('B', { chatFs: realFs, chatInUse: () => false });
      await W.until(() => B2.svc.hostStatus(CHAT)?.outcome === 'placed' || B2.svc.hostStatus(CHAT)?.outcome === 'already-placed', `kill ${k}: placed after the restart`, 120_000, 500);
      expect(fresh().length, `kill ${k}${tear ? ' torn' : ''}: exactly one fresh-id file`).toBe(1);
      expect(fs.readFileSync(fileOf(B2)).equals(other)).toBe(true);
      expect(fs.readdirSync(dir).filter((n) => !n.endsWith('.jsonl')), `kill ${k}: no stray temporary file`).toEqual([]);
      const f = path.join(dir, fresh()[0]); const N = fs.readFileSync(f).toString().split('\n').length - 1;
      fs.appendFileSync(f, cat(done(4))); await B2.svc.chatFeedPoke();
      await W.until(async () => { const r = await rowOf(B2); return !!r && r.versions.filter((v) => v.writer === hexOf(B2)).length === 1 && r.versions.some((v) => v.writer === hexOf(B2) && v.lines === N + 3); }, `kill ${k}: B's lines in one version`, 60_000, 250);
      await W.stopAll(); memo.clear();
    }
  }, 2_400_000);
});

describe('Continue here: a kill at every disk step of placing the chat', () => {
  it('leaves either no file or the whole file; started again it ends with the whole file and one version of B\'s lines', async () => {
    const hist = [...done(1), ...done(2)];
    // learn how many disk steps placing takes
    let total = 0;
    {
      const probe = new FaultFs(1_000_000, {});
      const { A, B } = await three(hist, { chatFs: probe });
      A.carrier.setOnline(false);
      const before = probe.ops; await B.svc.takeOver(CHAT, { reason: 'host-offline' }); total = probe.ops - before;
      await W.stopAll();
    }
    expect(total).toBeGreaterThan(3);
    let strays = 0;
    for (let k = 1; k <= total + 1; k++) {
      for (const tear of [false, true]) {
        const ffs = new FaultFs(1_000_000, { tear });
        const { A, B } = await three(hist, { chatFs: ffs });
        A.carrier.setOnline(false);
        // arm the kill k operations from now
        (ffs as unknown as { failAt: number }).failAt = ffs.ops + k;
        await B.svc.takeOver(CHAT, { reason: 'host-offline' }).catch((e) => { if (!(e instanceof InjectedCrash)) throw e; });
        expect(ffs.crashed, `kill ${k}: the injected kill really happened`).toBe(k <= total);
        const strayBefore = fs.readdirSync(path.dirname(fileOf(B))).filter((n) => !n.endsWith('.jsonl')).length;
        if (tear && k <= total) strays += strayBefore;
        const f = fileOf(B);
        const there = fs.existsSync(f);
        const whole = (): boolean => { const b = fs.readFileSync(f); return b.length > 0 && cat(hist).subarray(0, b.length).equals(b) && b.toString().endsWith('\n') && [...Array(hist.length + 1).keys()].some((n) => cat(hist.slice(0, n)).equals(b)); };
        if (there) expect(whole(), `kill ${k}${tear ? ' torn' : ''}: a file, if any, is whole`).toBe(true);
        // power comes back: B starts again on the same folders with the real disk door
        await W.stop('B'); const B2 = await W.boot('B', { chatFs: realFs });
        await W.until(async () => fs.existsSync(f) && whole() && fs.readFileSync(f).length > 0, `kill ${k}: the file is placed after the restart`, 60_000, 250);
        const N = B2.svc.hostStatus(CHAT)?.outcome === 'placed' ? (B2.svc.hostStatus(CHAT) as { lines: number }).lines : [...Array(hist.length + 1).keys()].find((n) => cat(hist.slice(0, n)).equals(fs.readFileSync(f))) as number;
        // the stray temporary files are swept
        const left = fs.readdirSync(path.dirname(f)).filter((n) => !n.endsWith('.jsonl'));
        expect(left, `kill ${k}: no stray temporary file`).toEqual([]);
        fs.appendFileSync(f, cat(done(4))); await B2.svc.chatFeedPoke();
        await W.until(async () => { const r = await rowOf(B2); return !!r && r.versions.filter((v) => v.writer === hexOf(B2)).length === 1 && r.versions.some((v) => v.writer === hexOf(B2) && v.lines === N + 3); }, `kill ${k}: B's lines in one version`, 60_000, 250);
        await W.stopAll();
      }
    }
    expect(strays, 'at least one torn kill left a temporary file that the next start swept').toBeGreaterThan(0);
  }, 1_800_000);

describe('a chat with no finished reply', () => {
  const first = (n: number): Buffer[] => once(`first${n}`, () => [cc.user(`only question ${n}`, { sessionId: SESSION }), cc.user(`second message ${n}`, { sessionId: SESSION })]);
  it('is taken over at the end of its last whole line: B gets the person\'s own messages as a file the app can resume', async () => {
    const hist = [...first(1)];
    const tells: boolean[] = []; let bDev: Dev | null = null;   // whether B's file was there at each time the windows were told
    const { A, B } = await three(hist, { onChatsChange: () => tells.push(!!bDev && fs.existsSync(fileOf(bDev))) });
    bDev = B;
    A.carrier.setOnline(false);
    await B.svc.takeOver(CHAT, { reason: 'host-offline' });
    expect(B.svc.hostStatus(CHAT)).toMatchObject({ outcome: 'placed', lines: hist.length });
    expect(fs.existsSync(fileOf(B))).toBe(true);
    await W.until(() => tells.includes(true), 'the windows are told again once the file is there', 5000);
    expect(fs.readFileSync(fileOf(B)).equals(cat(hist))).toBe(true);
  }, 120_000);
  /** Signs the takeover the way builds before the fix did (a REAL signed entry with point 0), by rewriting the point just before the control log signs it. */
  it('with finished replies and a partial reply is cut right after the question the partial reply answers', async () => {
    const hist = [...done(1), ...unfinished(2)];
    const { A, B } = await three(hist);
    A.carrier.setOnline(false);
    await B.svc.takeOver(CHAT, { reason: 'host-offline' });
    const st = B.svc.hostStatus(CHAT) as { outcome: string; lines: number };
    expect(st.outcome).toBe('placed'); expect(st.lines).toBe(4);   // the finished exchange (question, answer, its duration line) and the next question, nothing of the partial reply
  }, 120_000);
});
});
