// "Continue here", the data half, through REAL services (three devices, in-memory relay, virtual clock): after B takes a chat over from A, B holds a transcript the app's own runtime
// can resume, B's new lines reach every device as B's lines of the SAME chat, A's late lines are kept, and a kill at any disk step leaves the chat either not placed or whole.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from '../../src/main/mesh/store/fixtures';
import { FaultFs, InjectedCrash } from '../../src/main/mesh/store/fault-fs';
import { realFs } from '../../src/main/mesh/store/fsio';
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

describe('Continue here: the new host can carry the chat on', () => {
  it('B places the chat where the app resumes it (only up to the last finished reply), B\'s new lines reach A and C in the same chat, and the chat is listed once everywhere', async () => {
    const hist = [...done(1), ...done(2), ...unfinished(3)];
    const ready: string[] = [];
    const { A, B, C } = await three(hist, { onHostReady: (c) => ready.push(`${c.chat} ${c.outcome} ${c.lines}`) });
    expect(fs.existsSync(fileOf(B)), 'before taking over, B has no file of this chat').toBe(false);
    A.carrier.setOnline(false);
    await B.svc.takeOver(CHAT, { reason: 'host-offline' });
    // the file the app's own runtime would resume: the two finished exchanges, not the unfinished reply
    const st = B.svc.hostStatus(CHAT) as { outcome: string; lines: number };
    const N = st.lines;
    expect(st.outcome).toBe('placed');
    // the takeover point is a finished reply: after the first exchange's end and before the unfinished reply's lines (which are the last two lines of the history)
    expect(N).toBeGreaterThan(2); expect(N).toBeLessThanOrEqual(hist.length - unfinished(3).length);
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

  it('a shorter older copy of the chat on this device is extended to the takeover point; a file that is not part of the chat is kept and named', async () => {
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A'); const B = await W.boot('B');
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

  it('a different file with the chat\'s name is never replaced', async () => {
    const hist = [...done(1), ...done(2)];
    const { A, B } = await three(hist);
    const other = cat([cc.user('something else entirely', { sessionId: SESSION })]);
    fs.writeFileSync(fileOf(B), other);
    A.carrier.setOnline(false);
    await B.svc.takeOver(CHAT, { reason: 'host-offline' });
    expect(B.svc.hostStatus(CHAT)).toMatchObject({ outcome: 'kept-own-file', why: 'differs' });
    expect(fs.readFileSync(fileOf(B)).equals(other)).toBe(true);
  }, 300_000);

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

  it('a file that GREW between the check and the swap is not replaced (the proof is taken again right before the rename), and nothing the app wrote is lost', async () => {
    let target = ''; let grown = false; const extra = cat(done(7));
    // the file door appends to the old file while the new one is being finished (after the first check, before the last)
    const door = { ...realFs, async open(p: string, o: { create: boolean }) { const f = await realFs.open(p, o); if (!p.includes('.tmp-')) return f; return { ...f, write: f.write.bind(f), read: f.read.bind(f), size: f.size.bind(f), truncate: f.truncate.bind(f), close: f.close.bind(f), async sync() { if (!grown && target) { grown = true; fs.appendFileSync(target, extra); } await f.sync(); } }; } };
    const { B } = await olderCopy({ chatFs: door });
    target = fileOf(B);
    await B.svc.takeOver(CHAT, { reason: 'host-offline' });
    expect(grown, 'the file grew during the placement').toBe(true);
    // (the refusal was looked at again at once by the control-change pass: the file now holds a line that is not part of the chat, so it is kept as it is and named)
    expect(fs.readFileSync(target).equals(cat([...done(1), extra])), 'the app\'s file keeps every byte it had, including the late ones').toBe(true);
    expect(fs.readdirSync(path.dirname(target)).filter((n) => !n.endsWith('.jsonl')), 'the temporary file was removed').toEqual([]);
    await W.until(() => B.svc.hostStatus(CHAT)?.outcome === 'kept-own-file', 're-evaluated: kept', 120_000, 1_000);
    expect(B.svc.hostStatus(CHAT)).toMatchObject({ outcome: 'kept-own-file', why: 'differs' });
    expect(fs.readFileSync(target).equals(cat([...done(1), extra]))).toBe(true);
  }, 300_000);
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
});
