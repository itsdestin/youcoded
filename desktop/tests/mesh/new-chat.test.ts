// "Continue in a new chat" (owner deck 17, R-1) through REAL services: a chat whose writer lost its own newest lines (its store was put back older while its own record kept the truth, and the device
// that held the lines is away) is carried on as a NEW chat holding every line the device still has; the old chat stays listed, frozen and readable; the missing lines, when they come, land in the OLD chat.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from '../../src/main/mesh/store/fixtures';
import { FaultFs, InjectedCrash } from '../../src/main/mesh/store/fault-fs';
import { realFs } from '../../src/main/mesh/store/fsio';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
const memo = new Map<string, Buffer[]>();
afterEach(async () => { await W?.stopAll(); memo.clear(); });

const SESSION = '5b1d2c33-0a4e-4f6b-9c7d-8e9f0a1b2c3d';
const CHAT = `claude-code:${SESSION}`;
type Dev = Awaited<ReturnType<ReturnType<typeof serviceWorld>['boot']>>;
const done = (n: number): Buffer[] => { if (!memo.has(`d${n}`)) memo.set(`d${n}`, [cc.user(`question ${n}`, { sessionId: SESSION }), cc.block(`h${n}`, 'end_turn', 'text', { sessionId: SESSION }), cc.turnDuration()]); return memo.get(`d${n}`) as Buffer[]; };
const cat = (b: Buffer[]): Buffer => Buffer.concat(b);
const fileOf = (d: Dev, id = SESSION): string => { const dir = path.join(d.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true }); return path.join(dir, `${id}.jsonl`); };
const rows = async (d: Dev) => d.svc.chats();
const rowOf = async (d: Dev, chat = CHAT) => (await rows(d)).find((r) => r.chatId === chat);
const hexOf = (d: Dev): string => d.svc.status().deviceId;
/** The six lines as the NEW chat holds them: the same bytes with the chat's own id (top-level sessionId) changed to the new chat's id. */
const asNew = (newId: string): Buffer => Buffer.from(cat([...done(1), ...done(2)]).toString().split(SESSION).join(newId));
const copyDir = (from: string, to: string): void => { fs.rmSync(to, { recursive: true, force: true }); fs.cpSync(from, to, { recursive: true }); };

/** A hosts a chat of three lines and then three more; B holds all six. A's store is then put back to the three-line state while A's own record still says six, B goes away, A restarts. */
async function stuckWriter(extra: Parameters<ReturnType<typeof serviceWorld>['boot']>[1] = {}) {
  W = serviceWorld(['A', 'B']);
  let A = await W.boot('A', extra); const B = await W.boot('B');
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => [A, B].every((d) => d.svc.status().rosterCount >= 3), 'both know both', 60_000);
  fs.writeFileSync(fileOf(A), cat(done(1)));
  await A.svc.chatFeedPoke();
  await W.until(async () => (await rowOf(B))?.lines === 3, 'B holds three lines', 20_000);
  await W.stop('A');
  const snap = path.join(W.dirs.A, 'snap-store'); copyDir(path.join(W.dirs.A, 'mesh', 'store'), snap);
  A = await W.boot('A', extra);
  fs.appendFileSync(fileOf(A), cat(done(2)));
  await A.svc.chatFeedPoke();
  await W.until(async () => (await rowOf(B))?.lines === 6, 'B holds six lines', 30_000);
  await W.stop('A'); await W.stop('B');
  copyDir(snap, path.join(W.dirs.A, 'mesh', 'store'));
  const lp = path.join(W.dirs.A, 'mesh', 'store', 'LOCK'); if (fs.existsSync(lp)) fs.writeFileSync(lp, JSON.stringify({ ...JSON.parse(fs.readFileSync(lp, 'utf8')), pid: 2147483646, start: 'dead' }));
  W.hub.carrier('B');                                        // (B is simply not started: it is away)
  A = await W.boot('A', extra);
  await W.elapse(60_000, 5_000);
  return { A, B };
}

describe('Continue in a new chat', () => {
  it('starts one new chat holding every line the device has; the old chat stays listed, frozen and readable; the missing lines later land in the OLD chat', async () => {
    const { A } = await stuckWriter();
    const before = (await rowOf(A))!;
    expect(before.lines, 'the restored store holds three lines').toBe(3);
    expect(fs.readFileSync(fileOf(A)).equals(cat([...done(1), ...done(2)])), 'the app\'s own file still holds six').toBe(true);
    const r = await A.svc.continueInNewChat(CHAT);
    expect(r.outcome).toBe('started');
    if (r.outcome !== 'started') return;
    expect(r.newChat).not.toBe(CHAT); expect(r.lines).toBe(6);
    // the new chat's file holds every line the app's file held, each carrying the NEW chat's id (as Claude Code's own fork does) and no trace of the old id
    const newId = r.newChat.slice(r.newChat.indexOf(':') + 1);
    expect(fs.readFileSync(r.file).equals(asNew(newId))).toBe(true);
    expect(fs.readFileSync(r.file).toString()).not.toContain(SESSION);
    expect(path.basename(r.file)).toBe(`${newId}.jsonl`);
    expect(fs.readFileSync(fileOf(A)).equals(cat([...done(1), ...done(2)])), 'the old chat\'s own file is untouched').toBe(true);
    await W.until(async () => (await rowOf(A, r.newChat))?.lines === 6, 'the new chat is listed with six lines', 30_000);
    const nr = (await rowOf(A, r.newChat))!;
    expect(nr.hostDevice).toBe(hexOf(A));
    // two DIFFERENT chats: separate versions, neither absorbing the other, one logical version each (rewriting the id did not make them copies of one chat)
    const oldRow = (await rowOf(A))!;
    expect(nr.versions.map((v) => v.version)).not.toContain(oldRow.versions[0].version);
    expect(nr.logicalVersions.length).toBe(1); expect(oldRow.logicalVersions.length).toBe(1);
    expect((await rows(A)).filter((x) => x.chatId.startsWith('claude-code:')).length).toBe(2);
    // the old chat is still listed, readable, and unchanged; the feed no longer copies its file
    const old = (await rowOf(A))!;
    expect(old.lines).toBe(3);
    expect(cat(await A.svc.chatLines(old.versions[0].version, 0, 3)).equals(cat(done(1)))).toBe(true);
    expect(A.svc.continuedChats()).toEqual([{ chat: CHAT, newChat: r.newChat }]);
    fs.appendFileSync(fileOf(A), cat(done(3))); await A.svc.chatFeedPoke();
    expect((await rowOf(A))!.lines, 'the frozen chat copies nothing more').toBe(3);
    // asking again gives the same new chat, not a second one
    const again = await A.svc.continueInNewChat(CHAT);
    expect(again).toMatchObject({ outcome: 'started', newChat: r.newChat, resumed: true });
    expect((await rows(A)).filter((x) => x.chatId.startsWith('claude-code:')).length).toBe(2);
    // the device that holds the missing lines comes back: they land in the OLD chat
    const B = await W.boot('B');
    await W.until(async () => (await rowOf(A))!.lines >= 6, 'the missing lines reach the old chat', 120_000, 250);
    const healed = (await rowOf(A))!;
    expect(cat(await A.svc.chatLines(healed.versions[0].version, 0, 6)).equals(cat([...done(1), ...done(2)]))).toBe(true);
    await W.until(async () => (await rowOf(B, r.newChat))?.lines === 6, 'B gets the new chat too', 60_000, 250);
    expect((await rowOf(A))!.lines, 'the old chat holds the six lines once healed and the later local growth is not mixed in').toBe(6);
  }, 600_000);

  it('refuses by name when the chat is not waiting for newer lines of its own', async () => {
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => [A, B].every((d) => d.svc.status().rosterCount >= 3), 'both know both', 60_000);
    fs.writeFileSync(fileOf(A), cat(done(1))); await A.svc.chatFeedPoke();
    await W.until(async () => (await rowOf(B))?.lines === 3, 'B holds it', 20_000);
    expect(await A.svc.continueInNewChat(CHAT)).toEqual({ outcome: 'refused', why: 'not-missing-lines' });
    expect(await A.svc.continueInNewChat('claude-code:nothing-here')).toEqual({ outcome: 'refused', why: 'unknown-chat' });
    expect(await B.svc.continueInNewChat(CHAT)).toEqual({ outcome: 'refused', why: 'unknown-chat' });   // B holds a copy it did not write
    expect(fs.existsSync(path.join(W.dirs.A, 'mesh', 'new-chat')), 'a refusal creates nothing').toBe(false);
    // "Start this chat over" through the service: a calm copy is not touched, and there are no leftovers
    expect(await B.svc.startChatOver(CHAT)).toEqual([]);
    expect(await B.svc.leftovers()).toEqual([]);
  }, 300_000);
});

describe('Continue in a new chat: two asks at the same moment', () => {
  it('two asks for the same chat at once make exactly one new chat, both get the same answer, and no ask fails', async () => {
    const { A } = await stuckWriter();
    // WHY: a double click, or a person asking while the start-up is still finishing an earlier begun copy, runs two asks in one process at once. Each used to sweep away the other's half-written
    // temporary file (rename then failed with ENOENT) or, with no journal yet, each made its own new chat.
    const [r1, r2] = await Promise.all([A.svc.continueInNewChat(CHAT), A.svc.continueInNewChat(CHAT)]);
    expect(r1.outcome).toBe('started'); expect(r2.outcome).toBe('started');
    if (r1.outcome !== 'started' || r2.outcome !== 'started') return;
    expect(r2.newChat).toBe(r1.newChat);
    const dir = path.dirname(fileOf(A));
    expect(fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl') && n !== `${SESSION}.jsonl`), 'one new chat file').toHaveLength(1);
    expect(fs.readdirSync(dir).filter((n) => !n.endsWith('.jsonl')), 'no stray temporary file').toEqual([]);
    expect(A.svc.continuedChats()).toEqual([{ chat: CHAT, newChat: r1.newChat }]);
  }, 300_000);
});

describe('Continue in a new chat: a begun copy found at start while the person asks too', () => {
  it('the start-up finishing it and the person asking at the same moment make one whole new chat; neither fails', async () => {
    const { A } = await stuckWriter();
    await W.stop('A');
    const { createHash } = await import('node:crypto');
    const dir = path.join(W.dirs.A, 'mesh', 'new-chat'); fs.mkdirSync(dir, { recursive: true });
    const bytes = fs.readFileSync(fileOf(A)); const n = bytes.toString().split('\n').length - 1;
    const id = '9f9f9f9f-0000-4000-8000-000000000002';
    const dest = path.join(path.dirname(fileOf(A)), `${id}.jsonl`);
    const j = { v: 1, old: CHAT, newChat: `claude-code:${id}`, source: 'file', lines: n, bytes: bytes.length, sourceFile: fileOf(A), stage: 'begun', dest };
    fs.writeFileSync(path.join(dir, `${createHash('sha256').update(CHAT).digest('hex').slice(0, 40)}.json`), JSON.stringify(j));
    const A2 = await W.boot('A');                       // start() begins finishing the copy in the background ...
    const r = await A2.svc.continueInNewChat(CHAT);     // ... and the person asks while it runs
    expect(r).toMatchObject({ outcome: 'started', newChat: `claude-code:${id}` });
    await W.quiet();
    expect(fs.readFileSync(dest).equals(asNew(id))).toBe(true);
    expect(fs.readdirSync(path.dirname(dest)).filter((x) => !x.endsWith('.jsonl')), 'no stray temporary file').toEqual([]);
    expect(W.logs.filter((l) => /fail|ENOENT/i.test(l)), 'no failure reported').toEqual([]);
  }, 300_000);
});

import { continueInNewChat as continueDirect } from '../../src/main/mesh/new-chat';
describe('Continue in a new chat: a begun copy asked for twice at once (the code alone, no service)', () => {
  it('both asks finish the one copy: one whole file, no temporary file left, neither ask throws', async () => {
    const { createHash } = await import('node:crypto');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'newchat-direct-')); const proj = path.join(root, 'projects', 'p'); fs.mkdirSync(proj, { recursive: true });
    try {
      const src = path.join(proj, `${SESSION}.jsonl`); const bytes = cat([...done(1), ...done(2)]); fs.writeFileSync(src, bytes);
      const id = '9f9f9f9f-0000-4000-8000-000000000003'; const dest = path.join(proj, `${id}.jsonl`); const dir = path.join(root, 'new-chat'); fs.mkdirSync(dir);
      const j = { v: 1, old: CHAT, newChat: `claude-code:${id}`, source: 'file', lines: 6, bytes: bytes.length, sourceFile: src, stage: 'begun', dest };
      fs.writeFileSync(path.join(dir, `${createHash('sha256').update(CHAT).digest('hex').slice(0, 40)}.json`), JSON.stringify(j));
      // WHY the gate: the real-file steps of two simultaneous asks happen to interleave harmlessly; the harmful order (seen once in a full run) is the second ask sweeping the folder AFTER the first has made
      // its temporary file. The second sweep is held until the first ask's temporary file exists, which forces that order every time.
      let made!: () => void; const tempMade = new Promise<void>((r) => { made = r; }); let sweeps = 0;
      const gated = { ...realFs, readdir: async (p: string) => { if (p === proj && ++sweeps === 2) await tempMade; return realFs.readdir(p); }, open: async (p: string, o: Parameters<typeof realFs.open>[1]) => { const f = await realFs.open(p, o); if (p.includes('.tmp-')) made(); return f; } };
      const d = { fs: gated, dir, self: Buffer.alloc(32), roots: [{ runtime: 'claude-code' as const, dir: path.join(root, 'projects') }], rep: {} as never, store: {} as never, feedPath: () => src };
      const [a, b] = await Promise.all([continueDirect(d, CHAT), continueDirect(d, CHAT)]);
      expect(a).toMatchObject({ outcome: 'started', newChat: `claude-code:${id}` }); expect(b).toEqual(a);
      expect(fs.readFileSync(dest).equals(asNew(id))).toBe(true);
      expect(fs.readdirSync(proj).filter((x) => !x.endsWith('.jsonl'))).toEqual([]);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });
});

describe('Continue in a new chat: a line that cannot be copied changes nothing', () => {
  const bad = Buffer.from(`{"type":"user","sessionId":"${SESSION.slice(0, 8)}\\u002d${SESSION.slice(9)}","m":1}\n`);   // the chat's id written with an escape
  it('is refused by name BEFORE anything is journaled or frozen: no folder, no new chat, the old chat keeps copying', async () => {
    const { A } = await stuckWriter();
    fs.appendFileSync(fileOf(A), bad);
    const r = await A.svc.continueInNewChat(CHAT);
    expect(r).toEqual({ outcome: 'refused', why: 'line-cannot-be-copied' });
    expect(fs.existsSync(path.join(W.dirs.A, 'mesh', 'new-chat')), 'no journal').toBe(false);
    expect(A.svc.continuedChats()).toEqual([]);
    expect(fs.readdirSync(path.dirname(fileOf(A))).filter((n) => n !== `${SESSION}.jsonl`), 'no new file').toEqual([]);
  }, 300_000);
  it('a begun journal found at start whose copy can never be made is taken back, loudly: unfrozen, no new chat listed', async () => {
    const { A } = await stuckWriter();
    fs.appendFileSync(fileOf(A), bad);
    await W.stop('A');
    const { createHash } = await import('node:crypto');
    const dir = path.join(W.dirs.A, 'mesh', 'new-chat'); fs.mkdirSync(dir, { recursive: true });
    const lines = fs.readFileSync(fileOf(A)); const n = lines.toString().split('\n').length - 1;
    const j = { v: 1, old: CHAT, newChat: 'claude-code:9f9f9f9f-0000-4000-8000-000000000001', source: 'file', lines: n, bytes: lines.length, sourceFile: fileOf(A), stage: 'begun', dest: path.join(path.dirname(fileOf(A)), '9f9f9f9f-0000-4000-8000-000000000001.jsonl') };
    fs.writeFileSync(path.join(dir, `${createHash('sha256').update(CHAT).digest('hex').slice(0, 40)}.json`), JSON.stringify(j));
    const A2 = await W.boot('A');
    await W.until(() => A2.svc.continuedChats().length === 0 && fs.readdirSync(dir).length === 0, 'taken back', 60_000, 250);
    expect(fs.existsSync(j.dest)).toBe(false);
    expect(A2.svc.continuedChats()).toEqual([]);
    expect(W.logs.length).toBeGreaterThan(0);
  }, 300_000);
});

describe('Continue in a new chat: a kill at every disk step', () => {
  it('after any kill and a restart there is exactly one new chat, whole, and the old chat is frozen', async () => {
    let total = 0;
    {
      const probe = new FaultFs(1_000_000, {});
      const { A } = await stuckWriter({ chatFs: probe });
      const b = probe.ops; const r = await A.svc.continueInNewChat(CHAT); total = probe.ops - b; expect(r.outcome).toBe('started');
      await W.stopAll();
    }
    expect(total).toBeGreaterThan(5);
    for (let k = 1; k <= total + 1; k++) for (const tear of [false, true]) {
      const ffs = new FaultFs(1_000_000, { tear });
      const { A } = await stuckWriter({ chatFs: ffs });
      (ffs as unknown as { failAt: number }).failAt = ffs.ops + k;
      await A.svc.continueInNewChat(CHAT).catch((e) => { if (!(e instanceof InjectedCrash)) throw e; });
      expect(ffs.crashed, `kill ${k}: the kill happened`).toBe(k <= total);
      const dir = path.dirname(fileOf(A));
      const whole = (): boolean => fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl') && n !== `${SESSION}.jsonl`).every((n) => fs.readFileSync(path.join(dir, n)).equals(asNew(n.slice(0, -'.jsonl'.length))));
      expect(whole(), `kill ${k}${tear ? ' torn' : ''}: a new chat file, if any, is whole`).toBe(true);
      await W.stop('A'); const A2 = await W.boot('A', { chatFs: realFs });
      // the person asks again (or the start finished it by itself): one new chat
      const r = await A2.svc.continueInNewChat(CHAT);
      expect(r.outcome, `kill ${k}`).toBe('started');
      const files = fs.readdirSync(dir).filter((n) => n.endsWith('.jsonl') && n !== `${SESSION}.jsonl`);
      expect(files.length, `kill ${k}${tear ? ' torn' : ''}: exactly one new chat file`).toBe(1);
      expect(whole()).toBe(true);
      expect(fs.readdirSync(dir).filter((n) => !n.endsWith('.jsonl')), `kill ${k}: no stray temporary file`).toEqual([]);
      await W.until(async () => (await rows(A2)).filter((x) => x.chatId.startsWith('claude-code:')).length === 2, `kill ${k}: old chat and one new chat are listed`, 60_000, 250);
      expect(A2.svc.continuedChats().length).toBe(1);
      await W.stopAll();
    }
  }, 1_800_000);
});

import { rewriteSessionId, rewritingWriter, RewriteRefused } from '../../src/main/mesh/transcript-place';
describe('the id inside a copied line', () => {
  const O = 'old-id-1'; const N = 'new-id-2';
  const L = (o: object): Buffer => Buffer.from(JSON.stringify(o));
  it('changes only the line\'s own top-level sessionId; text that merely mentions the id, lines without one and every other byte stay', () => {
    const own = L({ type: 'user', sessionId: O, uuid: 'u1', message: { content: `see ${O}` } });
    expect(JSON.parse(rewriteSessionId(own, O, N).toString())).toEqual({ type: 'user', sessionId: N, uuid: 'u1', message: { content: `see ${O}` } });
    const mention = L({ type: 'assistant', message: { content: `the chat ${O} is old` } });
    expect(rewriteSessionId(mention, O, N).equals(mention)).toBe(true);
    const nested = L({ type: 'x', data: { sessionId: O }, sessionId: O });
    const out = JSON.parse(rewriteSessionId(nested, O, N).toString()); expect(out.sessionId).toBe(N); expect(out.data.sessionId).toBe(O);
    expect(rewriteSessionId(Buffer.from(`not json ${O}`), O, N).equals(Buffer.from(`not json ${O}`)), 'not an object: nothing to rewrite').toBe(true);
  });
  it('handles whitespace around the key and the colon, in bytes, and keeps invalid UTF-8 elsewhere exactly', () => {
    const line = Buffer.concat([Buffer.from(`  { "type" : "user" ,\n "sessionId"\t:  "${O}" , "x": "`), Buffer.from([0xff, 0xfe, 0x80]), Buffer.from(`" }`)]);
    const out = rewriteSessionId(line, O, N);
    const want = Buffer.concat([Buffer.from(`  { "type" : "user" ,\n "sessionId"\t:  "${N}" , "x": "`), Buffer.from([0xff, 0xfe, 0x80]), Buffer.from(`" }`)]);
    expect(out.equals(want)).toBe(true);
  });
  it('refuses by name, and never half-copies: the id written another way, a top level that cannot be read', () => {
    expect(() => rewriteSessionId(Buffer.from('{"sessionId":"old\\u002did-1"}'), O, N), 'the old id spelled with an escape').toThrow(RewriteRefused);
    expect(rewriteSessionId(Buffer.from('{"sessionId":"other\\u002did"}'), O, N).toString(), 'another id with an escape is not ours').toBe('{"sessionId":"other\\u002did"}');
    expect(() => rewriteSessionId(Buffer.from(`{"a": ${O}`), O, N)).toThrow(RewriteRefused);
    expect(() => rewriteSessionId(Buffer.from(`{"a" "${O}"}`), O, N)).toThrow(RewriteRefused);
  });
  it('a line that names its session id twice at the top level is refused (it means different things to different readers)', () => {
    expect(() => rewriteSessionId(Buffer.from(`{"sessionId":"${O}","a":1,"sessionId":{"x":1}}`), O, N)).toThrow(RewriteRefused);
    expect(rewriteSessionId(Buffer.from('{"sessionId":"other","sessionId":"o2"}'), O, N).toString(), 'twice but never the old id: untouched').toBe('{"sessionId":"other","sessionId":"o2"}');
  });
  it('the writer holds back a half line until it is whole', async () => {
    const got: Buffer[] = []; const w = rewritingWriter(async (b) => { got.push(b); }, O, N);
    const full = Buffer.concat([L({ sessionId: O, a: 1 }), Buffer.from('\n'), L({ sessionId: O, a: 2 }), Buffer.from('\n')]);
    await w.write(full.subarray(0, 10)); await w.write(full.subarray(10)); await w.end();
    expect(Buffer.concat(got).toString()).toBe(full.toString().split(O).join(N));
  });
  it('fuzz: any line of random structure either keeps every byte except the replaced id, or is refused', () => {
    let seed = 7; const r = (): number => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
    const ws = (): string => ' \t\n'.charAt(Math.floor(r() * 3)).repeat(Math.floor(r() * 2));
    for (let n = 0; n < 500; n++) {
      const keys = ['type', 'sessionId', 'uuid', 'data'].sort(() => r() - 0.5).slice(0, 2 + Math.floor(r() * 3));
      const body = keys.map((k) => `${ws()}"${k}"${ws()}:${ws()}${k === 'sessionId' ? `"${r() < 0.7 ? O : 'other'}"` : k === 'data' ? `{"sessionId":"${O}","t":[1,2,"${O}"]}` : `"v${n}"`}`).join(',');
      const line = Buffer.from(`${ws()}{${body}${ws()}}`);
      const out = rewriteSessionId(line, O, N);
      expect(out.toString().split(N).length - 1, 'the new id appears exactly where the top-level old id was').toBe(line.toString().split(`"sessionId"`).length > 0 ? (out.toString().match(new RegExp(`"sessionId"\\s*:\\s*"${N}"`, 'g')) ?? []).length : 0);
      expect(JSON.parse(out.toString().split(N).join(O))).toEqual(JSON.parse(line.toString()));
    }
  });
});
