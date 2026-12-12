// S2 behaviour tests. Crash, truncation, property and performance tests are in their own files.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import { ChatStore } from './store';
import { StoreError } from './errors';
import { ccConversation, cc, nativeConversation, awkward, native } from './fixtures';
import { CHAT, V, openWith, refChains, tmpRoot, listFiles } from './testkit';
import { realFs, type Fs } from './fsio';
import { readSideFor, writeSideFor } from './sidefile';
import { defaultChainSeeds, type ChainSeedFn } from './chain';

let t: Awaited<ReturnType<typeof tmpRoot>>;
beforeEach(async () => { t = await tmpRoot(); });
afterEach(async () => { await t.cleanup(); });

const rejects = async (p: Promise<unknown>, code: string) => { await expect(p).rejects.toMatchObject({ name: 'StoreError', code }); };

// A chat saved under an older rule gets its time in the background: the first answer is null, then it arrives.
async function timeAfterOpen(store: Awaited<ReturnType<typeof openWith>>, v: Uint8Array): Promise<number | null> {
  let got: number | null = null;
  await vi.waitFor(async () => { got = (await store.summary(v)).lastLineMs ?? null; expect(got).not.toBeNull(); }, { timeout: 10_000 });
  return got;
}
describe('append / head / hashAt / read', () => {
  it('stores lines, matches the independent chains, reads ranges back byte for byte', async () => {
    const { lines } = ccConversation();
    const s = await openWith(t.dir);
    expect(await s.append(V(1), 0, 0, lines)).toBe('ok');
    const ref = refChains(lines);
    const head = await s.head(V(1));
    expect(head).toMatchObject({ lines: lines.length, hash: ref.raw[lines.length], conversationHash: ref.conv, conversationLines: ref.convLines, evictedLines: 0 });
    for (const n of [0, 1, 5, lines.length]) expect(await s.hashAt(V(1), 0, n)).toBe(ref.raw[n]);
    expect(await s.hashAt(V(1), 0, lines.length + 1)).toBeNull();
    const got = await s.read(V(1), 0, 3, 9);
    expect((got as Buffer[]).map((b) => b.toString('hex'))).toEqual(lines.slice(3, 9).map((b) => b.toString('hex')));
    expect(await s.read(V(1), 0, 5, 5)).toEqual([]);
    expect((await s.read(V(1), 0, lines.length - 1, lines.length) as Buffer[]).length).toBe(1);
    await rejects(s.read(V(1), 0, lines.length - 1, lines.length + 50), 'bad-argument'); // past the head is refused, not clamped
  });

  it('segment must be 0; version must be registered; lines must be whole lines', async () => {
    const s = await openWith(t.dir);
    await rejects(Promise.resolve().then(() => s.append(V(1), 1, 0, [])), 'bad-argument');
    await rejects(s.head(V(9)), 'unknown-version');
    await rejects(Promise.resolve().then(() => s.append(V(1), 0, 0, [Buffer.from('no newline')])), 'bad-line');
    await rejects(Promise.resolve().then(() => s.append(V(1), 0, 0, [Buffer.from('two\nlines\n')])), 'bad-line');
    await rejects(Promise.resolve().then(() => s.append(V(1), 0, 0, [Buffer.alloc(0)])), 'bad-line');
    expect((await s.head(V(1))).lines).toBe(0); // a rejected call changed nothing
  });

  it('is idempotent: repeating, overlapping and extending calls converge; differing bytes are not-a-prefix', async () => {
    const lines = Array.from({ length: 10 }, (_, i) => cc.user('m' + i));
    const s = await openWith(t.dir);
    expect(await s.append(V(1), 0, 0, lines.slice(0, 6))).toBe('ok');
    expect(await s.append(V(1), 0, 0, lines.slice(0, 6))).toBe('ok');
    expect(await s.append(V(1), 0, 2, lines.slice(2, 10))).toBe('ok'); // overlap + extension
    expect((await s.head(V(1))).hash).toBe(refChains(lines).raw[10]);
    const before = await s.head(V(1));
    const tampered = Buffer.from(lines[4]); tampered[tampered.length - 3] ^= 0x01;
    expect(await s.append(V(1), 0, 3, [lines[3], tampered, lines[5]])).toBe('not-a-prefix');
    expect(await s.append(V(1), 0, 0, [cc.user('different first line')])).toBe('not-a-prefix');
    expect(await s.head(V(1))).toEqual(before);
    expect(await s.append(V(1), 0, 10, [])).toBe('ok');
  });

  it('parks lines that arrive with a gap and applies them when the gap fills; a duplicate park is harmless', async () => {
    const lines = Array.from({ length: 9 }, (_, i) => cc.user('p' + i));
    const s = await openWith(t.dir);
    expect(await s.append(V(1), 0, 6, lines.slice(6, 9))).toBe('parked');
    expect(await s.append(V(1), 0, 6, lines.slice(6, 9))).toBe('parked');
    expect(await s.append(V(1), 0, 3, lines.slice(3, 6))).toBe('parked');
    expect((await s.head(V(1))).lines).toBe(0);
    expect(await s.append(V(1), 0, 0, lines.slice(0, 3))).toBe('ok');
    const head = await s.head(V(1));
    expect(head.lines).toBe(9);
    expect(head.hash).toBe(refChains(lines).raw[9]);
    const parkedLeft = (await listFiles(t.dir)).filter((f) => f.endsWith('.park'));
    expect(parkedLeft).toEqual([]);
  });

  it('a parked append that is NOT a prefix is kept under rejected/, never deleted, and does not block others', async () => {
    const good = Array.from({ length: 4 }, (_, i) => cc.user('g' + i));
    const bad = [cc.user('x1'), cc.user('x2')];
    const s = await openWith(t.dir);
    await s.append(V(1), 0, 2, bad); // parked at line 2
    await s.append(V(1), 0, 0, good.slice(0, 3)); // fills the gap with different line 2
    expect((await s.head(V(1))).lines).toBe(3);
    expect((await listFiles(t.dir)).some((f) => f.includes('rejected') && f.endsWith('.park'))).toBe(true);
    expect(await s.append(V(1), 0, 3, good.slice(3))).toBe('ok');
  });

  it('handles awkward lines (invalid JSON, U+2028/2029, blank, 3 MB) byte for byte', async () => {
    const big = Buffer.from(JSON.stringify({ type: 'user', message: { content: 'y'.repeat(3_000_000) } }) + '\n');
    const lines = [awkward.lineSeparators(), awkward.invalidJson(), awkward.garbage(), awkward.spaced(), awkward.empty(), big, cc.user()];
    const s = await openWith(t.dir);
    await s.append(V(1), 0, 0, lines);
    const back = await s.read(V(1), 0, 0, lines.length) as Buffer[];
    expect(back.map((b) => createHash('sha256').update(b).digest('hex'))).toEqual(lines.map((b) => createHash('sha256').update(b).digest('hex')));
    expect((await s.verify(V(1))).ok).toBe(true);
  });
});

describe('persistence and structure', () => {
  it('survives reopening; chunks roll over and ranges can cross chunk files', async () => {
    const lines = Array.from({ length: 200 }, (_, i) => cc.user('row ' + i + ' ' + 'z'.repeat(300)));
    let s = await openWith(t.dir, V(1), { chunkBytes: 4096 });
    for (let i = 0; i < 200; i += 7) await s.append(V(1), 0, i, lines.slice(i, i + 7));
    await s.close();
    expect(fs.readdirSync(path.join(t.dir, 'versions', V(1).toString('hex'))).filter((f) => f.startsWith('body-')).length).toBeGreaterThan(5);
    s = await ChatStore.open(t.dir, { chunkBytes: 4096 });
    expect((await s.head(V(1))).hash).toBe(refChains(lines).raw[200]);
    const back = await s.read(V(1), 0, 10, 190) as Buffer[];
    expect(Buffer.concat(back).equals(Buffer.concat(lines.slice(10, 190)))).toBe(true);
    expect((await s.verify(V(1))).ok).toBe(true);
    expect((await s.listVersions()).map((v) => v.version.toString('hex'))).toEqual([V(1).toString('hex')]);
  });

  it('registering twice is fine; with other facts it conflicts; two versions are independent', async () => {
    const s = await openWith(t.dir);
    await s.registerVersion(V(1), { chatId: CHAT, runtime: 'claude-code' });
    await rejects(s.registerVersion(V(1), { chatId: 'other', runtime: 'claude-code' }), 'version-conflict');
    await s.registerVersion(V(2), { chatId: CHAT, runtime: 'claude-code', parent: V(1) });
    await s.append(V(1), 0, 0, [cc.user('a')]);
    expect((await s.head(V(2))).lines).toBe(0);
    const v = await s.listVersions();
    expect(v.find((x) => x.version.equals(V(2)))!.parent!.equals(V(1))).toBe(true);
  });

  it('version id is opaque and the chain seed is one replaceable function', async () => {
    const lines = [cc.user('a'), cc.user('b')];
    const custom: ChainSeedFn = (ctx) => { const base = defaultChainSeeds({ ...ctx, chatId: 'replaced:' + Buffer.from(ctx.version).toString('hex') }); return base; };
    const s1 = await openWith(t.dir, V(1), { seeds: custom });
    await s1.append(V(1), 0, 0, lines);
    const t2 = await tmpRoot();
    try {
      const s2 = await openWith(t2.dir, V(1));
      await s2.append(V(1), 0, 0, lines);
      expect((await s1.head(V(1))).hash).not.toBe((await s2.head(V(1))).hash); // a different rule gives different chains
      // and the default rule ignores the version id (T12 F6): same chat + lines under another version id: same chain
      await s2.registerVersion(V(77), { chatId: CHAT, runtime: 'claude-code' });
      await s2.append(V(77), 0, 0, lines);
      expect((await s2.head(V(77))).hash).toBe((await s2.head(V(1))).hash);
    } finally { await t2.cleanup(); }
  });

  it('two stores fed the same lines byte for byte have identical chains', async () => {
    const { lines } = ccConversation();
    const t2 = await tmpRoot();
    try {
      const a = await openWith(t.dir); const b = await openWith(t2.dir, V(1), { chunkBytes: 700 });
      await a.append(V(1), 0, 0, lines);
      for (const l of lines.map((x, i) => [i, x] as const)) await b.append(V(1), 0, l[0], [l[1]]);
      expect(await a.head(V(1))).toEqual(await b.head(V(1)));
      expect(await a.replyEnds(V(1))).toEqual(await b.replyEnds(V(1)));
    } finally { await t2.cleanup(); }
  });
});

describe('reply ends, summary, conversation reads', () => {
  it('replyEnds follow the lookahead rule and survive reopen; pending is reported', async () => {
    const { lines, confirmed, pending } = ccConversation();
    let s = await openWith(t.dir);
    await s.append(V(1), 0, 0, lines.slice(0, 9));
    await s.append(V(1), 0, 9, lines.slice(9)); // split mid-conversation: tracker state must carry across calls
    expect(await s.replyEnds(V(1))).toEqual({ confirmed, pending });
    await s.close();
    s = await ChatStore.open(t.dir);
    expect(await s.replyEnds(V(1))).toEqual({ confirmed, pending });
    const more = [cc.user('next')];
    await s.append(V(1), 0, lines.length, more); // confirms the pending candidate
    expect(await s.replyEnds(V(1))).toEqual({ confirmed: [...confirmed, pending], pending: null });
  });

  it('native reply ends', async () => {
    const { lines, confirmed } = nativeConversation();
    const s = await openWith(t.dir, V(3), {}, 'native', 'synthetic:native-1');
    await s.append(V(3), 0, 0, lines);
    expect(await s.replyEnds(V(3))).toEqual({ confirmed, pending: null });
    const sum = await s.summary(V(3));
    expect(sum).toMatchObject({ lines: lines.length, conversationLines: lines.length - 2, replyEnds: 2, cwd: '/synthetic/project' });
  });

  it('summary keeps the newest line\'s own recorded time apart from the arrival time', async () => {
    const s = await openWith(t.dir, V(1), { now: () => 5_000_000_000_000 });
    const line = Buffer.from(JSON.stringify({ type: 'user', timestamp: '2026-01-02T03:04:05.000Z', sessionId: 'x', message: { role: 'user', content: 'hi' } }) + '\n');
    await s.append(V(1), 0, 0, [line]);
    const sum = await s.summary(V(1));
    expect(sum.lastLineMs).toBe(Date.parse('2026-01-02T03:04:05.000Z')); expect(sum.lastAppendMs).toBe(5_000_000_000_000);
    await s.close();
  });
  const stamped = (ts: string | number, text = 'hi'): Buffer => Buffer.from(JSON.stringify({ type: 'user', message: { role: 'user', content: text }, timestamp: ts, sessionId: 'x' }) + '\n');
  it('a far-future or garbage line time is not believed, and an older line never moves the kept time back', async () => {
    const s = await openWith(t.dir, V(1), { now: () => 1_800_000_000_000 });
    await s.append(V(1), 0, 0, [stamped('2999-01-01T00:00:00.000Z')]);
    expect((await s.summary(V(1))).lastLineMs).toBeNull();
    await s.append(V(1), 0, 1, [stamped('garbage')]);
    expect((await s.summary(V(1))).lastLineMs).toBeNull();
    await s.close();
    const s2 = await openWith(t.dir, V(2), { now: () => 1_800_000_000_000 });
    await s2.append(V(2), 0, 0, [stamped('2026-03-01T00:00:00.000Z')]);
    await s2.append(V(2), 0, 1, [stamped('2026-02-01T00:00:00.000Z')]);
    expect(await timeAfterOpen(s2, V(2))).toBe(Date.parse('2026-03-01T00:00:00.000Z'));
    await s2.close();
  });
  const bookkeeping = (n: number): Buffer[] => Array.from({ length: n }, (_, i) => Buffer.from(JSON.stringify({ type: 'file-history-snapshot', messageId: `m${i}`, snapshot: {} }) + '\n'));
  it('a transcript that ends in bookkeeping lines with no time still gets the time of the last line that has one', async () => {
    const s = await openWith(t.dir, V(1), { now: () => 1_800_000_000_000 });
    await s.append(V(1), 0, 0, [stamped('2026-04-05T06:07:08.000Z'), ...bookkeeping(12)]);
    expect((await s.summary(V(1))).lastLineMs).toBe(Date.parse('2026-04-05T06:07:08.000Z'));
    // a later append of bookkeeping only keeps it
    await s.append(V(1), 0, 13, bookkeeping(3));
    expect((await s.summary(V(1))).lastLineMs).toBe(Date.parse('2026-04-05T06:07:08.000Z'));
    await s.close();
    // and a summary rebuilt on open finds it past the same trailing lines, and keeps it saved
    const dir = path.join(t.dir, 'versions'); fs.rmSync(path.join(dir, fs.readdirSync(dir)[0], 'summary.json'));
    const s2 = await ChatStore.open(t.dir);
    expect(await timeAfterOpen(s2, V(1))).toBe(Date.parse('2026-04-05T06:07:08.000Z'));
    await s2.close();
  });
  it('bookkeeping lines with a time, written minutes after the last message, do not move the chat\'s time', async () => {
    const s = await openWith(t.dir, V(1), { now: () => 1_800_000_000_000 });
    const note = Buffer.from(JSON.stringify({ type: 'system', subtype: 'turn_duration', timestamp: '2026-04-05T06:12:08.000Z', sessionId: 'x' }) + '\n');
    await s.append(V(1), 0, 0, [stamped('2026-04-05T06:07:08.000Z'), note, note]);
    expect((await s.summary(V(1))).lastLineMs).toBe(Date.parse('2026-04-05T06:07:08.000Z'));
    await s.close();
  });
  // The real key orders (measured on Claude Code transcripts): an assistant line has its type AFTER the long message, right before uuid and timestamp; a user line has the type before the message.
  const assistantReal = (ts: string): Buffer => Buffer.from(JSON.stringify({ parentUuid: 'p', isSidechain: false, message: { role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(3000) }] }, requestId: 'r', type: 'assistant', uuid: 'u1', timestamp: ts, sessionId: 's' }) + '\n');
  const userReal = (ts: string): Buffer => Buffer.from(JSON.stringify({ parentUuid: null, isSidechain: false, promptId: 'p', type: 'user', message: { role: 'user', content: 'y'.repeat(3000) }, uuid: 'u2', timestamp: ts, sessionId: 's' }) + '\n');
  const attachmentReal = (ts: string): Buffer => Buffer.from(JSON.stringify({ parentUuid: 'p', isSidechain: false, attachment: { type: 'hook_success' }, type: 'attachment', uuid: 'u3', timestamp: ts, sessionId: 's' }) + '\n');
  it('an assistant reply counts (its type sits after the message), the newest message wins whatever the file order, and a bookkeeping line written later does not', async () => {
    const s = await openWith(t.dir, V(1), { now: () => 1_800_000_000_000 });
    await s.append(V(1), 0, 0, [userReal('2026-04-05T06:00:00.000Z'), assistantReal('2026-04-05T06:03:00.030Z'), assistantReal('2026-04-05T06:03:00.000Z'), attachmentReal('2026-04-05T06:20:00.000Z')]);
    expect((await s.summary(V(1))).lastLineMs).toBe(Date.parse('2026-04-05T06:03:00.030Z'));
    await s.close();
  });
  it('two stores given the same lines in different batches end with the same time', async () => {
    const lines = [userReal('2026-04-05T06:00:00.000Z'), assistantReal('2026-04-05T06:03:00.000Z'), attachmentReal('2026-04-05T06:20:00.000Z')];
    const one = await openWith(t.dir, V(1), { now: () => 1_800_000_000_000 }); await one.append(V(1), 0, 0, lines);
    const whole = (await one.summary(V(1))).lastLineMs; await one.close();
    const other = await openWith(t.dir, V(2), { now: () => 1_800_000_000_000 }); await other.append(V(2), 0, 0, [lines[0]]); await other.append(V(2), 0, 1, [lines[1]]); await other.append(V(2), 0, 2, [lines[2]]);
    expect(whole).not.toBeNull(); expect((await other.summary(V(2))).lastLineMs).toBe(whole);
    await other.close();
  });
  it('a time saved by an older rule is recomputed on open, not kept', async () => {
    const s = await openWith(t.dir, V(1), { now: () => 1_800_000_000_000 });
    await s.append(V(1), 0, 0, [userReal('2026-04-05T06:00:00.000Z'), assistantReal('2026-04-05T06:03:00.000Z'), attachmentReal('2026-04-05T06:20:00.000Z')]);
    await s.close();
    const dir = path.join(t.dir, 'versions'); const sp = path.join(dir, fs.readdirSync(dir)[0], 'summary.json'); const key = fs.readdirSync(dir)[0];
    const r = await readSideFor(realFs, sp, { role: 'summary', key });
    if (r.kind !== 'ok') throw new Error('summary not readable');
    const old: Record<string, unknown> = { ...(r.value as Record<string, unknown>), lastLineMs: Date.parse('2026-04-05T06:20:00.000Z') }; delete old.lineRule;   // as saved by the earlier rule, bookkeeping included
    await writeSideFor(realFs, sp, { role: 'summary', key }, old);
    const s2 = await ChatStore.open(t.dir);
    expect(await timeAfterOpen(s2, V(1))).toBe(Date.parse('2026-04-05T06:03:00.000Z'));
    await s2.close();
  });
  const toolResultReal = (ts: string, size: number): Buffer => Buffer.from(JSON.stringify({ parentUuid: 'p', isSidechain: false, promptId: 'p', type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok'.repeat(1500) }] }, uuid: 'u4', timestamp: ts, toolUseResult: { stdout: 'z'.repeat(size) }, sessionId: 's' }) + '\n');
  const sideOf = async (key: string): Promise<Record<string, unknown>> => {
    const r = await readSideFor(realFs, path.join(t.dir, 'versions', key, 'summary.json'), { role: 'summary', key });
    if (r.kind !== 'ok') throw new Error('summary not readable'); return r.value as Record<string, unknown>;
  };
  it('a tool-result line whose time sits before a huge result still counts', async () => {
    const s = await openWith(t.dir, V(1), { now: () => 1_800_000_000_000 });
    await s.append(V(1), 0, 0, [userReal('2026-04-05T06:00:00.000Z'), toolResultReal('2026-04-05T06:05:00.000Z', 200_000)]);
    expect((await s.summary(V(1))).lastLineMs).toBe(Date.parse('2026-04-05T06:05:00.000Z'));
    await s.close();
  });
  it('a time a day ahead is not believed, a time a minute ahead is', async () => {
    const now = 1_800_000_000_000; const iso = (ms: number): string => new Date(ms).toISOString();
    const s = await openWith(t.dir, V(1), { now: () => now });
    await s.append(V(1), 0, 0, [userReal(iso(now - 60_000)), userReal(iso(now + 3 * 3_600_000))]);
    expect((await s.summary(V(1))).lastLineMs).toBe(now - 60_000);
    await s.append(V(1), 0, 2, [userReal(iso(now + 60_000))]);
    expect((await s.summary(V(1))).lastLineMs).toBe(now + 60_000);
    await s.close();
  });
  it('a rebuilt summary is saved with the current rule, so the next open does not work the time out again', async () => {
    const s = await openWith(t.dir, V(1), { now: () => 1_800_000_000_000 });
    await s.append(V(1), 0, 0, [userReal('2026-04-05T06:00:00.000Z'), assistantReal('2026-04-05T06:03:00.000Z')]);
    await s.close();
    const key = fs.readdirSync(path.join(t.dir, 'versions'))[0];
    fs.unlinkSync(path.join(t.dir, 'versions', key, 'summary.json'));
    const s2 = await ChatStore.open(t.dir);
    expect(await timeAfterOpen(s2, V(1))).toBe(Date.parse('2026-04-05T06:03:00.000Z'));
    await s2.close();
    expect((await sideOf(key)).lineRule).toBe(2);
  });
  it('lines after a stale saved summary move its time forward when the chat is opened', async () => {
    const s = await openWith(t.dir, V(1), { now: () => 1_800_000_000_000 });
    await s.append(V(1), 0, 0, [userReal('2026-04-05T06:00:00.000Z'), assistantReal('2026-04-05T06:03:00.000Z')]);
    await s.close();
    const key = fs.readdirSync(path.join(t.dir, 'versions'))[0];
    const old = { ...(await sideOf(key)), lines: 1, lastLineMs: Date.parse('2026-04-05T06:00:00.000Z'), lineRule: 2 };
    await writeSideFor(realFs, path.join(t.dir, 'versions', key, 'summary.json'), { role: 'summary', key }, old);
    const s2 = await ChatStore.open(t.dir);
    expect((await s2.summary(V(1))).lastLineMs).toBe(Date.parse('2026-04-05T06:03:00.000Z'));
    await s2.close();
  });
  it('one chat whose time cannot be worked out is skipped and the others still get theirs', async () => {
    const CHATS = 5;
    const lines = [userReal('2026-04-05T06:00:00.000Z'), assistantReal('2026-04-05T06:03:00.000Z')];
    for (let c = 1; c <= CHATS; c++) { const w = await openWith(t.dir, V(c), { now: () => 1_800_000_000_000 }, 'claude-code', `synthetic:chat-${c}`); await w.append(V(c), 0, 0, lines); await w.close(); }
    for (const key of fs.readdirSync(path.join(t.dir, 'versions'))) {
      const old = { ...(await sideOf(key)) }; delete old.lineRule; delete old.lastLineMs;
      await writeSideFor(realFs, path.join(t.dir, 'versions', key, 'summary.json'), { role: 'summary', key }, old);
    }
    let armed = false; let thrown = 0;
    // the clock is read only when a time is being worked out: the first chat looked at fails, the rest do not
    const s = await ChatStore.open(t.dir, { now: () => { if (armed && thrown === 0) { thrown++; throw new Error('clock broke'); } return 1_800_000_000_000; } });
    armed = true;
    await Promise.all(Array.from({ length: CHATS }, (_, i) => s.summary(V(i + 1))));
    await vi.waitFor(async () => { const times = await Promise.all(Array.from({ length: CHATS }, async (_, i) => (await s.summary(V(i + 1))).lastLineMs ?? null)); expect(times.filter((x) => x !== null).length).toBe(CHATS - 1); }, { timeout: 10_000 });
    expect(thrown).toBe(1);
    await s.close();
  });
  it('many chats saved under an older rule cost a few file operations each, and are answered before the times arrive', async () => {
    const CHATS = 60; const LINES = 40;
    const lines = Array.from({ length: LINES }, (_, i) => (i % 2 ? assistantReal : userReal)(`2026-04-05T06:${String(i).padStart(2, '0')}:00.000Z`));
    for (let c = 1; c <= CHATS; c++) { const w = await openWith(t.dir, V(c), { now: () => 1_800_000_000_000 }, 'claude-code', `synthetic:chat-${c}`); await w.append(V(c), 0, 0, lines); await w.close(); }
    for (const key of fs.readdirSync(path.join(t.dir, 'versions'))) {
      const old = { ...(await sideOf(key)) }; delete old.lineRule; delete old.lastLineMs;
      await writeSideFor(realFs, path.join(t.dir, 'versions', key, 'summary.json'), { role: 'summary', key }, old);
    }
    let ops = 0;
    const counting: Fs = { ...realFs, open: async (p, o) => { ops++; return realFs.open(p, o); } };
    const s = await ChatStore.open(t.dir, { fs: counting, now: () => 1_800_000_000_000 });
    const first = await Promise.all(Array.from({ length: CHATS }, (_, i) => s.summary(V(i + 1))));
    expect(first.every((x) => x.lines === LINES)).toBe(true);
    for (let c = 1; c <= CHATS; c++) expect(await timeAfterOpen(s, V(c))).toBe(Date.parse('2026-04-05T06:39:00.000Z'));
    await s.close();
    // old rule: one call per line (about 40 x 6 operations per chat); now one ranged read for the lot
    expect(ops / CHATS).toBeLessThan(40);
  });
  it('a chat stored before the line time existed gets it from its last held lines when it is opened', async () => {
    const s = await openWith(t.dir, V(1), { now: () => 1_800_000_000_000 });
    await s.append(V(1), 0, 0, [stamped('2026-02-03T04:05:06.000Z')]);
    await s.close();
    const dir = path.join(t.dir, 'versions'); const sub = fs.readdirSync(dir)[0]; const sp = path.join(dir, sub, 'summary.json');
    fs.rmSync(sp);                                                   // as a store from before the field: the summary is rebuilt
    const s2 = await ChatStore.open(t.dir);
    expect(await timeAfterOpen(s2, V(1))).toBe(Date.parse('2026-02-03T04:05:06.000Z'));
    await s2.close();
  });
  it('summary: title, model, folder, counts, arrival time from the injected clock', async () => {
    let now = 1000;
    const lines = [cc.user('hi'), cc.block('m1', 'end_turn', 'text'), cc.title('Synthetic name'), cc.bookkeeping()];
    const s = await openWith(t.dir, V(1), { now: () => now++ });
    await s.append(V(1), 0, 0, lines);
    expect(await s.summary(V(1))).toMatchObject({ lines: 4, conversationLines: 2, title: 'Synthetic name', model: 'synthetic-model-1', cwd: '/synthetic/project', lastAppendMs: expect.any(Number) });
    // the line's own recorded time is kept apart from the arrival time (a newly copied chat is not "just used")
    await s.close();
    const s2 = await ChatStore.open(t.dir);
    expect((await s2.summary(V(1))).title).toBe('Synthetic name');
  });

  it('a summary file that is behind (kill after the index sync) is caught up from flagged lines on open', async () => {
    const s = await openWith(t.dir);
    await s.append(V(1), 0, 0, [cc.user('a'), cc.block('m1', 'end_turn', 'text')]);
    await s.append(V(1), 0, 2, [cc.title('Caught up title'), cc.bookkeeping()]);
    await s.close();
    const sp = path.join(t.dir, 'versions', V(1).toString('hex'), 'summary.json');
    fs.writeFileSync(sp, JSON.stringify({ title: null, model: null, cwd: null, lastAppendMs: null, lines: 0 })); // as if the save never happened
    const s2 = await ChatStore.open(t.dir);
    expect(await s2.summary(V(1))).toMatchObject({ title: 'Caught up title', model: 'synthetic-model-1', cwd: '/synthetic/project' });
  });

  it('conversationLines yields only user/assistant lines with their line numbers, in batches', async () => {
    const { lines } = ccConversation();
    const s = await openWith(t.dir);
    await s.append(V(1), 0, 0, lines);
    const got: number[] = [];
    for await (const batch of s.conversationLines(V(1), 0, 3)) { expect(batch.length).toBeLessThanOrEqual(3); for (const b of batch) { got.push(b.line); expect(b.bytes.equals(lines[b.line])).toBe(true); } }
    const expected = lines.map((l, i) => [l, i] as const).filter(([l]) => /"type":"(user|assistant)"/.test(l.toString())).map(([, i]) => i);
    expect(got).toEqual(expected);
  });
});

describe('set-asides and forks', () => {
  it('forkVersion at a point inside the conversation keeps the chain, the reply ends before the cut and the summary; the old version is unchanged', async () => {
    const { lines } = ccConversation();
    const s = await openWith(t.dir);
    await s.append(V(1), 0, 0, lines);
    const ref = refChains(lines);
    expect(await s.forkVersion(V(1), 8, V(2))).toEqual({ lines: 8, created: true });
    expect((await s.head(V(2))).hash).toBe(ref.raw[8]);
    expect((await s.head(V(1))).hash).toBe(ref.raw[lines.length]);
    expect((await s.replyEnds(V(2))).confirmed).toEqual((await s.replyEnds(V(1))).confirmed.filter((n) => n < 8));
    expect(await s.append(V(2), 0, 8, [cc.user('new host line')])).toBe('ok');            // the new host continues from the cut with different lines
    expect((await s.verify(V(2))).ok).toBe(true);
    expect((await s.verify(V(1))).ok).toBe(true);
    expect((await s.summary(V(2))).lines).toBe(9);
  });

  it('setAsideDamaged moves the files to aside/ (kept) and RETIRES the id: nothing is served or appended under it any more, parks stay where they were', async () => {
    const lines = Array.from({ length: 5 }, (_, i) => cc.user('d' + i));
    const s = await openWith(t.dir);
    await s.append(V(1), 0, 0, lines.slice(0, 3));
    await s.append(V(1), 0, 4, lines.slice(4));
    const { asideName } = await s.setAsideDamaged(V(1));
    await rejects(s.head(V(1)), 'damaged');
    await rejects(s.append(V(1), 0, 0, lines.slice(0, 4)), 'damaged');
    expect(fs.readdirSync(path.join(t.dir, 'aside', asideName)).sort()).toContain('index.bin');
    expect(fs.readdirSync(path.join(t.dir, 'versions', V(1).toString('hex'), 'parked')).length).toBe(1);   // kept, never read again
    expect((await s.setAsideDamaged(V(1))).asideName).toBe(asideName);                                      // idempotent
    expect(fs.readdirSync(path.join(t.dir, 'aside')).length).toBe(1);
  });
});

describe('eviction', () => {
  const vhex = V(1).toString('hex');
  // the store only evicts when its caller-supplied verifier says the proof is genuine
  const accept = { proofVerifier: () => true };
  const proofFor = async (s: ChatStore, through: number) => { const hash = (await s.hashAt(V(1), 0, through))!; return { kind: 'holders-confirmed' as const, version: vhex, through, hash, acks: [{ holder: 'dev-a', version: vhex, lines: through, hash, signature: 'sig' }] }; };

  it('refuses without a well-formed proof, with a stale or foreign hash, or past the head', async () => {
    const lines = Array.from({ length: 6 }, (_, i) => cc.user('e' + i));
    const s = await openWith(t.dir, V(1), { chunkBytes: 64, ...accept });
    await s.append(V(1), 0, 0, lines);
    const good = await proofFor(s, 4);
    const ackOf = (o: object) => [{ ...good.acks[0], ...o }];
    for (const bad of [undefined, null, {}, { ...good, kind: 'x' }, { ...good, acks: [] }, { ...good, acks: ackOf({ holder: '' }) }, { ...good, acks: [...good.acks, ...good.acks] }, { ...good, through: 0 }, { ...good, hash: 'zz' }, { ...good, hash: 'ab'.repeat(32) }, { ...good, through: 7 }]) {
      await rejects(s.evictBody(V(1), bad as any), 'bad-proof');
    }
    expect((await s.head(V(1))).evictedLines).toBe(0);
    expect(await s.read(V(1), 0, 0, 6)).not.toBe('evicted');
  });

  it('evicts bodies, keeps chain values, serves reads as evicted, still answers hashAt and idempotent appends, restores', async () => {
    const lines = Array.from({ length: 20 }, (_, i) => cc.user('e' + i + 'x'.repeat(40)));
    const s = await openWith(t.dir, V(1), { chunkBytes: 256, ...accept });
    await s.append(V(1), 0, 0, lines.slice(0, 12));
    await s.append(V(1), 0, 12, lines.slice(12));
    const ref = refChains(lines);
    const r = await s.evictBody(V(1), await proofFor(s, 15));
    expect(r.evictedLines).toBe(15); expect(r.freedBytes).toBeGreaterThan(0);
    expect(await s.read(V(1), 0, 0, 3)).toBe('evicted');
    expect(await s.read(V(1), 0, 14, 16)).toBe('evicted');
    expect((await s.read(V(1), 0, 15, 20) as Buffer[]).length).toBe(5);
    expect(await s.hashAt(V(1), 0, 7)).toBe(ref.raw[7]);
    expect((await s.head(V(1))).hash).toBe(ref.raw[20]);
    expect(await s.append(V(1), 0, 0, lines.slice(0, 10))).toBe('ok'); // overlap check uses the kept chain values
    expect(await s.append(V(1), 0, 2, [cc.user('tampered')])).toBe('not-a-prefix');
    const extra = cc.user('after eviction');
    expect(await s.append(V(1), 0, 20, [extra])).toBe('ok'); // growing after eviction works
    expect((await s.verify(V(1))).ok).toBe(true);
    // wrong lines are refused and change nothing
    const wrong = lines.slice(0, 15).map((l, i) => (i === 3 ? cc.user('wrong') : l));
    await rejects(s.restoreBody(V(1), wrong), 'bad-argument');
    expect(await s.read(V(1), 0, 0, 2)).toBe('evicted');
    expect((await s.restoreBody(V(1), lines)).restoredLines).toBe(20);
    expect(Buffer.concat(await s.read(V(1), 0, 0, 20) as Buffer[]).equals(Buffer.concat(lines))).toBe(true);
    expect((await s.verify(V(1))).ok).toBe(true);
    // evicted state survives reopen
    await s.evictBody(V(1), await proofFor(s, 21));
    await s.close();
    const s2 = await ChatStore.open(t.dir, { chunkBytes: 256 });
    expect((await s2.head(V(1))).evictedLines).toBe(21);
    expect(await s2.read(V(1), 0, 0, 1)).toBe('evicted');
    expect((await s2.head(V(1))).hash).toBe(refChains([...lines, extra]).raw[21]);
  });

});

describe('extras', () => {
  it('stores by content hash, refuses mismatches and bad hashes', async () => {
    const s = await openWith(t.dir);
    const bytes = Buffer.from('synthetic extra bytes');
    const hash = createHash('sha256').update(bytes).digest('hex');
    expect(await s.hasExtra(hash)).toBe(false);
    expect(await s.putExtra(hash, bytes)).toBe('stored');
    expect(await s.putExtra(hash, bytes)).toBe('present');
    expect(await s.hasExtra(hash)).toBe(true);
    expect((await s.readExtra(hash))!.equals(bytes)).toBe(true);
    expect(await s.readExtra('00'.repeat(32))).toBeNull();
    await expect(s.putExtra('00'.repeat(32), bytes)).rejects.toBeInstanceOf(StoreError);
    await expect(s.hasExtra('../../etc/passwd')).rejects.toBeInstanceOf(StoreError);
  });
});

describe('control log storage', () => {
  // an entry's id is the SHA-256 of its body (the store refuses anything else)
  const bodyOf = (n: number) => Buffer.from('opaque-' + n);
  const id = (n: number) => createHash('sha256').update(bodyOf(n)).digest('hex');
  const entry = (n: number, seen: number[] = [], chat = 'synthetic:chat-1') => ({ id: id(n), chat, seen: seen.map(id), body: bodyOf(n) });

  it('appends in order, reports duplicates, parks entries whose seen ids are missing and applies them later', async () => {
    let s = await openWith(t.dir);
    expect(await s.appendControl(entry(1))).toBe('ok');
    expect(await s.appendControl(entry(1))).toBe('duplicate');
    expect(await s.appendControl(entry(3, [2]))).toBe('parked');
    expect(await s.appendControl(entry(3, [2]))).toBe('parked');
    expect((await s.parkedControl('synthetic:chat-1')).map((e) => e.id)).toEqual([id(3)]);
    expect(await s.appendControl(entry(4, [3]))).toBe('parked');
    expect(await s.appendControl(entry(2, [1]))).toBe('ok'); // unlocks 3 then 4
    const log = await s.controlLog('synthetic:chat-1');
    expect(log.map((e) => e.id)).toEqual([id(1), id(2), id(3), id(4)]);
    expect(Buffer.from(log[2].body).toString()).toBe('opaque-3');
    expect(await s.parkedControl('synthetic:chat-1')).toEqual([]);
    await s.close();
    s = await ChatStore.open(t.dir);
    expect((await s.controlLog('synthetic:chat-1')).map((e) => e.id)).toEqual([id(1), id(2), id(3), id(4)]);
    expect(await s.controlLog('synthetic:other')).toEqual([]);
  });

  it('rejects malformed envelopes', async () => {
    const s = await openWith(t.dir);
    await rejects(s.appendControl({ ...entry(1), id: 'short' }), 'bad-argument');
    await rejects(s.appendControl({ ...entry(1), seen: ['x'] }), 'bad-argument');
    await rejects(s.appendControl({ ...entry(1), chat: '' }), 'bad-argument');
  });
});

describe('never touches anything outside its root', () => {
  it('writes only under the root', async () => {
    const parent = fs.mkdtempSync(path.join(t.dir, 'p-'));
    const root = path.join(parent, 'store');
    fs.writeFileSync(path.join(parent, 'sentinel'), 'x');
    const s = await openWith(root);
    await s.append(V(1), 0, 0, [cc.user('a')]);
    await s.appendControl({ id: createHash('sha256').update('b').digest('hex'), chat: 'c', seen: [], body: Buffer.from('b') });
    expect(fs.readdirSync(parent).sort()).toEqual(['sentinel', 'store']);
  });
});
