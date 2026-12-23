// Searching past chats: what the app writes to its on-disk index so old
// conversations can be found later. Real files in a temp folder, no mocks.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { extractCcUserTurns, isRealUserTurn, extractNativeUserTurns } from '../src/main/chatsearch-index/index-core';
import {
  chatsearchDir, turnsPath, statePath, metaPath, acquireBuildLock, refreshTurns, readState,
} from '../src/main/chatsearch-index/index-store';
import { decodeTurnLine, CHATSEARCH_FORMAT_VERSION } from '../src/main/chatsearch-index/index-format';
import { refreshChatsearchIndex, resolveTranscriptPathTwoStep } from '../src/main/chatsearch-index/index-service';
import { onConversationMetaChanged, emitConversationMetaChanged } from '../src/main/conversations/service';
import type { ConversationRecord } from '../src/main/conversations/store-core';

const T = '2026-07-26T18:04:11.000Z';
const EPOCH = Date.parse(T);

// Real Claude Code line shapes, trimmed to what the "did the person type this" gate reads.
const cc = (content: unknown, over: Record<string, unknown> = {}) => JSON.stringify({
  type: 'user', promptId: 'p', uuid: 'u', timestamp: T, message: { role: 'user', content }, ...over,
}) + '\n';
// The native harness writes epoch-ms timestamps and { data: { text } }.
const nat = (text: unknown, ts: number = EPOCH) => JSON.stringify({ type: 'user-message', uuid: 'u', timestamp: ts, data: { text } }) + '\n';
const nativeHeader = JSON.stringify({ v: 1, sessionId: 's', harnessId: 'assistant', cwd: '/x', createdAt: 1 }) + '\n';

let tmp: string;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-chatsearch-')); });
afterEach(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {} });

describe('which lines of a transcript count as something the person said', () => {
  it('keeps typed prompts from a Claude Code transcript and drops plumbing, junk and a half-written last line', () => {
    const complete = [
      cc('typed one'),
      cc([{ type: 'tool_result', tool_use_id: 't', content: 'output' }]), // carries a promptId but holds no text
      cc([{ type: 'text', text: 'Base directory for this skill' }], { isMeta: true }),
      cc('<system-reminder>plumbing</system-reminder>'),
      cc('   '),
      JSON.stringify({ type: 'assistant', promptId: 'p', message: { content: 'reply' } }) + '\n',
      JSON.stringify({ type: 'user', message: { content: 'no prompt id' } }) + '\n',
      JSON.stringify({ type: 'user', promptId: 'p' }) + '\n',
      'null\n"a string"\n', '\n', '{ not json\n', '{"type":"user"\x00 }\n',
      // Only text blocks are joined; the tool-result block between them is ignored.
      cc([{ type: 'text', text: 'one' }, { type: 'tool_result', content: 'ignored' }, { type: 'text', text: 'two' }]),
      cc('héllo wörld — em dash'),
    ].join('');
    const chunk = complete + '{"type":"user","promptId":"p","mess';

    const { turns, consumedBytes } = extractCcUserTurns(chunk, 'conv-1', 7);

    expect(turns).toEqual([
      { conversationId: 'conv-1', turn: 7, ts: T, text: 'typed one' },
      { conversationId: 'conv-1', turn: 8, ts: T, text: 'one\ntwo' },
      { conversationId: 'conv-1', turn: 9, ts: T, text: 'héllo wörld — em dash' },
    ]);
    // WHY bytes, not characters: the next read seeks by byte offset, so a character
    // count would desync on any non-ASCII prompt. The unfinished tail is left for next time.
    expect(consumedBytes).toBe(Buffer.byteLength(complete, 'utf8'));
    expect(consumedBytes).toBeGreaterThan(complete.length);
    expect(extractCcUserTurns('{"partial', 'c', 1)).toEqual({ turns: [], consumedBytes: 0 });
    // The gate itself needs a prompt id and a message, not just a user type.
    expect([{ type: 'user', promptId: 'p' }, { type: 'user', message: {} }, { type: 'assistant', promptId: 'p', message: {} }, null].map(isRealUserTurn)).toEqual([false, false, false, false]);
    expect(isRealUserTurn({ type: 'user', promptId: 'p', message: {} })).toBe(true);
    // An unreadable timestamp is stored empty rather than as an invalid date.
    expect(extractCcUserTurns(cc('x', { timestamp: 'not a date' }), 'c', 1).turns[0].ts).toBe('');
  });

  it('reads the native lane: skips the file header only at the start, ignores replies, converts epoch time', () => {
    const wrapped = nat('<system-reminder>x</system-reminder>');
    const assistant = JSON.stringify({ type: 'assistant-text', uuid: 'a', timestamp: EPOCH, data: { text: 'reply' } }) + '\n';
    const body = nat('echo something') + assistant + nat('') + nat(undefined) + wrapped;
    const partial = '{"type":"user-mess';

    const fromStart = extractNativeUserTurns(nativeHeader + body + partial, 'conv-n', 1, true);
    expect(fromStart.turns).toEqual([{ conversationId: 'conv-n', turn: 1, ts: new Date(EPOCH).toISOString(), text: 'echo something' }]);
    expect(fromStart.consumedBytes).toBe(Buffer.byteLength(nativeHeader + body, 'utf8'));

    // Resuming mid-file starts past the header already, so the first line is a real message.
    const resumed = extractNativeUserTurns(nat('resumed message'), 'conv-n', 5, false);
    expect(resumed.turns.map((t) => [t.turn, t.text])).toEqual([[5, 'resumed message']]);
  });
});

describe('keeping the index current as transcripts change', () => {
  let dir: string;
  const write = (rel: string, body: string) => {
    const p = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
    return p;
  };
  const readTurns = (provider = 'claude') => fs.readFileSync(turnsPath(dir, provider), 'utf8')
    .split('\n').filter(Boolean).map((l) => decodeTurnLine(l)!);
  const textsOf = (id: string) => readTurns().filter((t) => t.conversationId === id);
  beforeEach(() => { dir = chatsearchDir(tmp); fs.mkdirSync(dir, { recursive: true }); });

  it('indexes new chats, appends growth, re-reads rewrites, keeps vanished chats and never follows a symlink', async () => {
    const a = write('t/a.jsonl', cc('first', { timestamp: '2026-07-01T00:00:00.000Z' }) + cc('second', { timestamp: '2026-07-09T00:00:00.000Z' }));
    const b = write('t/b.jsonl', cc('old-one') + cc('old-two'));
    const c = write('t/c.jsonl', cc('remembered'));
    write('t/real.jsonl', cc('real'));
    const link = path.join(tmp, 't', 'link.jsonl');
    fs.symlinkSync('real.jsonl', link, 'file');
    const conversations = [a, b, c, link].map((transcriptPath, i) => ({ id: ['a', 'b', 'c', 'linked'][i], transcriptPath }));
    const refresh = () => refreshTurns({ dir, provider: 'claude', conversations });

    const first = await refresh();
    expect(textsOf('a').map((t) => [t.turn, t.text])).toEqual([[1, 'first'], [2, 'second']]);
    expect(first.get('a')).toMatchObject({ turnCount: 2 });
    expect(textsOf('linked')).toEqual([]);
    expect(readState(dir, 'claude').conversations.a).toMatchObject({ firstTurnTs: '2026-07-01T00:00:00.000Z', lastTurnTs: '2026-07-09T00:00:00.000Z' });

    const before = fs.readFileSync(turnsPath(dir, 'claude'), 'utf8');
    await refresh();
    expect(fs.readFileSync(turnsPath(dir, 'claude'), 'utf8')).toBe(before); // nothing changed, nothing written

    fs.appendFileSync(a, cc('third')); // grows: only the new line is added, nothing else rewritten
    const grown = await refresh();
    expect(grown.get('a')!.turnCount).toBe(3);
    expect(textsOf('a').map((t) => [t.turn, t.text])).toEqual([[1, 'first'], [2, 'second'], [3, 'third']]);
    expect(textsOf('b')).toHaveLength(2);

    fs.writeFileSync(b, cc('rewritten')); // shrinks (/clear, compaction): must start over, not splice
    fs.rmSync(c); // vanishes: its turns are the whole value of the index, keep them
    const later = await refresh();

    expect(textsOf('a').map((t) => [t.turn, t.text])).toEqual([[1, 'first'], [2, 'second'], [3, 'third']]);
    expect(textsOf('b').map((t) => [t.turn, t.text])).toEqual([[1, 'rewritten']]);
    expect(textsOf('c').map((t) => t.text)).toEqual(['remembered']);
    expect(later.get('c')!.turnCount).toBe(1);
  });

  it('repairs a write that was interrupted, but never truncates an index that predates the byte-count record', async () => {
    const p = write('t/a.jsonl', cc('first') + cc('second'));
    const conversations = [{ id: 'a', transcriptPath: p }];
    await refreshTurns({ dir, provider: 'claude', conversations });
    const committed = fs.readFileSync(turnsPath(dir, 'claude'), 'utf8');
    expect(readState(dir, 'claude').turnsBytes).toBe(Buffer.byteLength(committed, 'utf8'));

    // A crash between the turns write and the state write leaves an orphaned tail.
    fs.appendFileSync(turnsPath(dir, 'claude'), 'not-json-and-never-committed\n');
    await refreshTurns({ dir, provider: 'claude', conversations });
    expect(fs.readFileSync(turnsPath(dir, 'claude'), 'utf8')).toBe(committed);

    // An older state file has no turnsBytes: "unknown" must never be read as "truncate to zero",
    // and an unchanged transcript must not be re-read (the distinct legacy line would be replaced).
    const size = fs.statSync(p).size;
    const legacy = JSON.stringify({ c: 'a', t: 1, ts: '2026-01-01T00:00:00.000Z', x: 'legacy' }) + '\n';
    fs.writeFileSync(turnsPath(dir, 'claude'), legacy);
    fs.writeFileSync(statePath(dir, 'claude'), JSON.stringify({
      v: CHATSEARCH_FORMAT_VERSION, provider: 'claude',
      conversations: { a: { offset: size, size, turnCount: 1, firstTurnTs: T, lastTurnTs: T } },
    }));
    await refreshTurns({ dir, provider: 'claude', conversations });
    expect(fs.readFileSync(turnsPath(dir, 'claude'), 'utf8')).toBe(legacy);
  });

  it('reports only the bytes it actually read when a transcript is bigger than one read', async () => {
    // Over the 8MB per-cycle read cap; the rest catches up next cycle, and the size must not overclaim.
    const big = write('t/big.jsonl', Array.from({ length: 13 }, (_, i) => cc(`${'x'.repeat(700_000)}-${i}`)).join(''));
    expect(fs.statSync(big).size).toBeGreaterThan(8 * 1024 * 1024);

    const stats = await refreshTurns({ dir, provider: 'claude', conversations: [{ id: 'big', transcriptPath: big }] });

    const reported = stats.get('big')!.sizeBytes;
    expect(reported).toBeLessThan(fs.statSync(big).size);
    expect(reported).toBe(readState(dir, 'claude').conversations.big.offset);
  });

  it('skips a single line larger than one read and keeps indexing after it', async () => {
    const huge = 'x'.repeat(8 * 1024 * 1024 + 1000);
    const p = write('t/huge.jsonl', cc(huge) + cc('after the huge line'));
    const conversations = [{ id: 'h', transcriptPath: p }];
    await refreshTurns({ dir, provider: 'claude', conversations });
    await refreshTurns({ dir, provider: 'claude', conversations }); // the rest catches up on the next cycle
    expect(readTurns()).toHaveLength(1);
    expect(fs.readFileSync(turnsPath(dir, 'claude'), 'utf8')).toContain('after the huge line');
  });

  it('indexes a native session without its header line', async () => {
    const p = write('n/n1.jsonl', nativeHeader + nat('native hello'));
    await refreshTurns({ dir, provider: 'native', lane: 'native', conversations: [{ id: 'n1', transcriptPath: p }] });
    expect(readTurns('native').map((t) => t.text)).toEqual(['native hello']);
  });

  it('finds the words a person said in an Antigravity chat saved in our own lane', async () => {
    const { AgyStore } = await import('../src/main/agy/store');
    const store = new AgyStore(tmp);
    await store.create({ v: 1, provider: 'antigravity', sessionId: 'agy-chat', acpSessionId: 'S', cwd: '/work/proj', createdAt: 1 });
    await store.append('/work/proj', { type: 'user-message', sessionId: 'agy-chat', uuid: 'u1', timestamp: EPOCH, data: { text: 'where is the zebra report' } } as never);
    await store.append('/work/proj', { type: 'assistant-text', sessionId: 'agy-chat', uuid: 'u2', timestamp: 2, data: { text: 'in the reports folder', partId: 'p' } } as never);
    const stats = await refreshTurns({ dir, provider: 'antigravity', lane: 'antigravity', conversations: [{ id: 'agy-chat', transcriptPath: store.pathFor('/work/proj', 'agy-chat') }] });
    expect(readTurns('antigravity').map((t) => t.text)).toEqual(['where is the zebra report']);
    expect(stats.get('agy-chat')).toMatchObject({ turnCount: 1 });
  });
});

describe('only one app builds the index at a time', () => {
  let dir: string;
  beforeEach(() => { dir = chatsearchDir(tmp); fs.mkdirSync(dir, { recursive: true }); });
  const staleLock = () => {
    const lock = path.join(dir, '.build-lock');
    fs.mkdirSync(lock, { recursive: true });
    const old = new Date(Date.now() - 10 * 60_000);
    fs.utimesSync(lock, old, old);
    return lock;
  };

  it('refuses a second builder until the first lets go, and takes over a lock left by a crash', async () => {
    const release = await acquireBuildLock(dir);
    expect(release).not.toBeNull();
    expect(await acquireBuildLock(dir)).toBeNull();
    release!();
    const third = await acquireBuildLock(dir);
    expect(third).not.toBeNull();
    third!();

    staleLock();
    const taken = await acquireBuildLock(dir);
    expect(taken).not.toBeNull();
    taken!();
  });

  // WHY: two builders can see the same stale lock; the takeover renames it to a unique claim
  // path (atomic) so only one wins. A real race needs two processes, so this pins the part that
  // can be checked here: if the claim step cannot complete, back off with null instead of throwing.
  it('backs off cleanly when the stale-lock claim cannot complete', async () => {
    vi.useFakeTimers();
    try {
      const lock = staleLock();
      const claim = `${lock}.stale-${process.pid}-${Date.now()}`;
      fs.mkdirSync(claim, { recursive: true });
      fs.writeFileSync(path.join(claim, 'occupied'), 'x');
      expect(await acquireBuildLock(dir)).toBeNull();
    } finally { vi.useRealTimers(); }
  });
});

describe('building the whole index for a set of conversations', () => {
  const rec = (over: Partial<ConversationRecord> = {}): ConversationRecord => ({
    schema: 1, id: 'c1', provider: 'claude', projectName: 'youcoded', originalPath: '/p', title: 'A conversation',
    lastActive: T, device: 'd', flags: {}, transcriptRef: 'claude/transcripts/youcoded/c1.jsonl',
    createdAt: T, note: '', noteUpdatedAt: '', ...over,
  });
  const build = (records: ConversationRecord[], resolve: (r: ConversationRecord) => string, provider = 'claude') =>
    refreshChatsearchIndex({
      homeRoot: tmp, storeRoot: tmp, tagLabels: new Map(),
      lanes: [{ provider, lane: provider as 'claude' | 'native', records, resolveTranscriptPath: resolve }],
    });
  const meta = (provider = 'claude') => JSON.parse(fs.readFileSync(metaPath(chatsearchDir(tmp), provider), 'utf8'));
  const turnsText = (provider = 'claude') => {
    const f = turnsPath(chatsearchDir(tmp), provider);
    return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '';
  };
  const put = (p: string, body: string) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, body); return p; };

  it('writes titles and counts for found chats and marks a chat whose transcript is gone', async () => {
    const t = put(path.join(tmp, 'c1.jsonl'), cc('the indexed message'));
    await build([rec(), rec({ id: 'gone' })], (r) => (r.id === 'c1' ? t : path.join(tmp, 'missing.jsonl')));

    expect(meta().conversations.c1).toMatchObject({ title: 'A conversation', turnCount: 1, tombstone: false });
    expect(meta().conversations.gone.tombstone).toBe(true);
    expect(turnsText()).toContain('the indexed message');
  });

  it('skips the cycle while another builder holds the lock', async () => {
    fs.mkdirSync(path.join(chatsearchDir(tmp), '.build-lock'), { recursive: true });
    expect(await build([rec()], () => '/nope')).toBe(false);
    expect(fs.existsSync(metaPath(chatsearchDir(tmp), 'claude'))).toBe(false);
  });

  // WHY: an unreadable sync space looks identical to "zero conversations". Overwriting a good
  // file with an empty one would also stamp a fresh refreshedAt and hide the CLI's staleness banner.
  it('never replaces a good index with an empty rebuild, but the very first build may be empty', async () => {
    await build([], () => '/nope');
    expect(meta().conversations).toEqual({});

    const t = put(path.join(tmp, 'c1.jsonl'), cc('kept'));
    await build([rec()], () => t);
    const good = fs.readFileSync(metaPath(chatsearchDir(tmp), 'claude'), 'utf8');
    expect(JSON.parse(good).conversations.c1).toBeTruthy();

    await build([], () => t);
    expect(fs.readFileSync(metaPath(chatsearchDir(tmp), 'claude'), 'utf8')).toBe(good);
  });

  it('leaves out a record that belongs to the other lane, in both the metadata and the turns', async () => {
    const t = put(path.join(tmp, 'wrong-lane.jsonl'), cc('should never be indexed under claude'));
    await build([rec({ transcriptRef: 'native/sessions/x/c1.jsonl' })], () => t);

    expect(meta().conversations.c1).toBeUndefined();
    expect(turnsText()).toBe('');
  });

  it('finds transcripts in the synced space when the local copy is missing, and prefers the local copy when both exist', async () => {
    const space = path.join(tmp, 'store');
    const spaceFile = (lane: string, id: string, body: string) => put(path.join(space, lane, 'transcripts', 'youcoded', `${id}.jsonl`), body);
    spaceFile('claude', 'synced', cc('from the synced space'));
    spaceFile('claude', 'both', cc('stale space copy'));
    const localBoth = put(path.join(tmp, 'local-both.jsonl'), cc('live local copy'));
    spaceFile('native', 'nsynced', nativeHeader + nat('native lane from synced space'));
    const local = (id: string) => (id === 'both' ? localBoth : path.join(tmp, `no-local-${id}.jsonl`));
    const resolveFor = (r: ConversationRecord) => resolveTranscriptPathTwoStep(r, local(r.id), space);
    const ref = (lane: string, id: string) => `${lane}/transcripts/youcoded/${id}.jsonl`;

    await refreshChatsearchIndex({
      homeRoot: tmp, storeRoot: space, tagLabels: new Map(),
      lanes: [
        { provider: 'claude', lane: 'claude', resolveTranscriptPath: resolveFor,
          records: ['synced', 'both', 'neither'].map((id) => rec({ id, transcriptRef: ref('claude', id) })) },
        { provider: 'native', lane: 'native', resolveTranscriptPath: resolveFor,
          records: ['nsynced', 'nneither'].map((id) => rec({ id, provider: 'native', transcriptRef: ref('native', id) })) },
      ],
    });

    const claude = meta().conversations;
    expect(claude.synced).toMatchObject({ tombstone: false, turnCount: 1 });
    expect(claude.neither.tombstone).toBe(true);
    expect(turnsText()).toContain('from the synced space');
    expect(turnsText()).toContain('live local copy');
    expect(turnsText()).not.toContain('stale space copy');
    expect(meta('native').conversations.nsynced.tombstone).toBe(false);
    expect(meta('native').conversations.nneither.tombstone).toBe(true);
    expect(turnsText('native')).toContain('native lane from synced space');
  });

  it('does not trust a coincidental local file when the record has no original path, and never reads outside the store', async () => {
    const space = path.join(tmp, 'store');
    const spaceFile = put(path.join(space, 'claude', 'transcripts', 'youcoded', 'c1.jsonl'), cc('space'));
    const local = put(path.join(tmp, 'coincidental-local.jsonl'), cc('local'));
    expect(resolveTranscriptPathTwoStep(rec({ originalPath: '' }), local, space)).toBe(spaceFile);

    const secret = put(path.join(tmp, 'secret.jsonl'), cc('SECRET OUTSIDE THE STORE ROOT'));
    const escape = path.relative(space, secret).split(path.sep).join('/');
    const nowhere = path.join(tmp, 'no-such-local.jsonl');
    // A traversing ref must fall back to the (missing) local guess so the chat reads as deleted.
    expect(resolveTranscriptPathTwoStep(rec({ transcriptRef: escape }), nowhere, space)).toBe(nowhere);

    await refreshChatsearchIndex({
      homeRoot: tmp, storeRoot: space, tagLabels: new Map(),
      lanes: [{ provider: 'claude', lane: 'claude', records: [rec({ transcriptRef: escape })],
        resolveTranscriptPath: (r) => resolveTranscriptPathTwoStep(r, nowhere, space) }],
    });
    expect(turnsText()).not.toContain('SECRET OUTSIDE');
  });
});

describe('metadata-change notifications', () => {
  it('tell every listener once, stop after unsubscribing, and survive a listener that throws', () => {
    let count = 0;
    let reached = false;
    const off = onConversationMetaChanged(() => { count++; });
    const offBad = onConversationMetaChanged(() => { throw new Error('boom'); });
    const offGood = onConversationMetaChanged(() => { reached = true; });
    expect(() => emitConversationMetaChanged()).not.toThrow();
    expect([count, reached]).toEqual([1, true]);
    off(); offBad(); offGood();
    emitConversationMetaChanged();
    expect(count).toBe(1);
  });
});
