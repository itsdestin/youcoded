// How a built-in assistant chat is saved to disk and read back: the header line, the events
// after it, streaming-text merging, what is never saved, a failed write, the Resume list, and the markers that
// let a later turn point at saved text. Everything goes through the real SessionStore + NativeHome.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { NativeHome } from '../src/main/native-home';
import { SessionStore, validatedDeltaReferences, type NativeSessionHeader } from '../src/main/harness/session-store';
import { AcceptedHistoryStore } from '../src/main/harness/accepted-history-store';
import { restorePortableHistory } from '../src/main/harness/history-rebuild';
import { compactionSourceDigest } from '../src/main/harness/compaction-record';
import { looseData } from '../src/shared/types';
import { malformedEv } from './helpers/transcript-events';

const HEADER: NativeSessionHeader = {
  v: 1, sessionId: 's-1', harnessId: 'chat',
  binding: { providerId: 'openrouter', modelId: 'meta-llama/llama-3-8b' },
  cwd: 'C:/Users/x/proj', createdAt: 1720600000000,
};
const CWD = HEADER.cwd;
const ev = (type: string, data: any, uuid: string, sessionId = 's-1'): any => ({ type, sessionId, uuid, timestamp: 1720600001000, data });
const noData = (type: string, uuid: string) => {
  const e: any = malformedEv(type, undefined, { uuid, sessionId: 's-1', timestamp: 0 });
  delete e.data;
  return e;
};

let root: string;
let store: SessionStore;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-sstore-'));
  store = new SessionStore(new NativeHome(root));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

/** Append each event in order (the host serialises appends per session). */
async function appendAll(...events: any[]) { for (const e of events) await store.append(CWD, e); }
const saved = () => store.readEvents('s-1', CWD);
const types = () => saved().map((e) => e.type);
const rawFile = () => fs.readFileSync(store.transcriptPath('s-1', CWD), 'utf8');

describe('saving a chat and reading it back', () => {
  it('keeps the header, tool edits (with their diff), and per-turn and helper spending exactly as recorded', async () => {
    await store.create(HEADER);
    expect(store.readHeader('s-1', CWD)).toEqual(HEADER);
    expect(await store.readHeaderAsync('s-1', CWD)).toEqual(HEADER);
    expect(store.readHeader('nope', CWD)).toBeNull();

    const patch = [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: [' keep', '-gone', '+new'] }];
    const events = [
      ev('tool-use', { toolUseId: 'c1', toolName: 'Edit', toolInput: { file_path: 'a.ts' } }, 'tu1'),
      ev('tool-result', { toolUseId: 'c1', toolName: 'Edit', toolResult: 'ok', isError: false, structuredPatch: patch }, 'tr1'),
      // WHY: the status-bar totals are rebuilt from these on resume; losing one makes a resumed chat report less than it showed live.
      ev('turn-complete', { stopReason: 'end_turn', usage: { inputTokens: 1200, outputTokens: 300, cacheReadTokens: 900, cacheCreationTokens: 100 } }, 't1'),
      ev('subagent-usage', { model: 'child', parentAgentToolUseId: 'tc-1', agentId: 'child-1',
        usage: { inputTokens: 6000, outputTokens: 600, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0.027, free: false } }, 'su1'),
    ];
    await appendAll(...events);
    expect(saved()).toEqual(events);
    expect(rawFile()).toContain('"toolName":"Edit"');
  });

  it('drops a repeated event id, keeps id-less ones, and stays in order across several turns', async () => {
    await store.create(HEADER);
    await appendAll(
      ev('user-message', { text: 'q1' }, 'u1'), ev('user-message', { text: 'q1' }, 'u1'),
      ev('assistant-text', { text: 'a1', partId: 'p1' }, 'a1'), ev('turn-complete', {}, 't1'),
      ev('user-message', { text: 'q2' }, 'u2'), ev('assistant-text', { text: 'a2', partId: 'p2' }, 'a2'), ev('turn-complete', {}, 't2'),
    );
    expect(types()).toEqual(['user-message', 'assistant-text', 'turn-complete', 'user-message', 'assistant-text', 'turn-complete']);
    // Events without an id cannot be told apart, so none may be eaten.
    await appendAll(ev('user-message', { text: 'x' }, ''), ev('user-message', { text: 'y' }, ''));
    expect(saved().slice(-2).map((e) => looseData(e).text)).toEqual(['x', 'y']);
  });

  it('files the chat under a fixed folder name that differs from Claude Code\'s on a lower-case Windows drive', async () => {
    // FREEZE PIN: changing this orphans every existing saved chat.
    const { nativeStoreSlug, ccProjectSlug } = await import('../src/main/slug-encoding');
    expect(nativeStoreSlug('c:\\Users\\d\\proj')).toBe('c--Users-d-proj');
    expect(ccProjectSlug('c:\\Users\\d\\proj')).toBe('C--Users-d-proj');
  });
});

describe('streamed text is merged before it is saved', () => {
  it('merges same-part deltas into one saved event, splits on a new part, and flushes the open one at the turn end', async () => {
    await store.create(HEADER);
    await appendAll(
      ev('user-message', { text: 'hi' }, 'u1'),
      ev('assistant-thinking', { text: 'think-a', partId: 'r1' }, 'r1a'), ev('assistant-thinking', { text: '-b', partId: 'r1' }, 'r1b'),
      ev('assistant-text', { text: 'Hel', partId: 'p1' }, 'a1'), ev('assistant-text', { text: 'lo!', partId: 'p1' }, 'a2'),
      ev('assistant-thinking', { text: 'more', partId: 'r2' }, 'r2a'),
      ev('turn-complete', { stopReason: 'end_turn' }, 't1'),
    );
    expect(types()).toEqual(['user-message', 'assistant-thinking', 'assistant-text', 'assistant-thinking', 'turn-complete']);
    expect(saved().map((e) => looseData(e).text)).toEqual(['hi', 'think-a-b', 'Hello!', 'more', undefined]);
  });

  it('never saves the on-screen-only signals, and none of them cuts the streaming part in two', async () => {
    await store.create(HEADER);
    const signals = [
      ['session-error', { text: 'boom' }],
      ['assistant-thinking', { stallWarning: { retryInMs: 15000, willRetry: true } }],
      ['assistant-thinking', {}],
      ['assistant-thinking', { stalled: true }],
      ['assistant-thinking', { toolPreparing: { toolCallId: 'c1', toolName: 'Write', chars: 512 } }],
      ['assistant-thinking', { usageProgress: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0.01 } }],
    ] as const;
    await store.append(CWD, ev('assistant-text', { text: 'Hel', partId: 'p1' }, 'a1'));
    // session-error is a turn end (flushes the open part, then is saved as the red note's record); the others are not.
    await store.append(CWD, ev(signals[0][0], signals[0][1], 'err0'));
    expect(types()).toEqual(['assistant-text', 'session-error']);
    await store.append(CWD, ev('assistant-text', { text: 'lo', partId: 'p1' }, 'a2'));
    for (const [i, [t, d]] of signals.slice(1).entries()) await store.append(CWD, ev(t, d, `sig${i + 1}`));
    await store.append(CWD, ev('assistant-text', { text: '!', partId: 'p1' }, 'a3'));
    await store.append(CWD, ev('turn-complete', {}, 't1'));
    expect(saved().map((e) => [e.type, looseData(e).text])).toEqual([['assistant-text', 'Hel'], ['session-error', 'boom'], ['assistant-text', 'lo!'], ['turn-complete', undefined]]);
    expect(rawFile()).not.toMatch(/sig\d|stallWarning|toolPreparing|usageProgress/);
  });

  it('after Retry, abandoned text is not saved, the removal note is, and a reused part id starts fresh', async () => {
    await store.create(HEADER);
    // Still-buffered abandoned text is discarded, even when the retry reuses the same part id.
    await appendAll(
      ev('assistant-text', { text: 'Now I will dispatch', partId: 'p1' }, 'a1'),
      ev('assistant-thinking', { dropPart: { partIds: ['p1'] } }, 'd1'),
      ev('assistant-text', { text: 'recovered', partId: 'p1' }, 'a2'), ev('turn-complete', {}, 't1'),
    );
    expect(saved().map((e) => [e.type, looseData(e).text])).toEqual([['assistant-thinking', undefined], ['assistant-text', 'recovered'], ['turn-complete', undefined]]);
    expect(looseData(saved()[0]).dropPart).toEqual({ partIds: ['p1'] });
  });

  it('after Retry, text that already reached disk is cancelled by a note written before the replacement; unrelated parts are untouched', async () => {
    await store.create(HEADER);
    await appendAll(
      ev('assistant-text', { text: 'abandoned', partId: 'p1' }, 'a1'),
      ev('assistant-text', { text: 'also abandoned', partId: 'p2' }, 'a2'), // flushes p1 to disk
      ev('assistant-thinking', { dropPart: { partIds: ['p1', 'p2'] } }, 'drop'),
      ev('assistant-text', { text: 'replacement', partId: 'p1' }, 'a3'), ev('turn-complete', {}, 'done'),
    );
    expect(saved().map((e) => e.uuid)).toEqual(['a1', 'drop', 'a3', 'done']);

    // A drop naming a DIFFERENT part leaves the open one alone.
    await store.create({ ...HEADER, sessionId: 's-2' });
    const s2 = (e: any) => store.append(CWD, { ...e, sessionId: 's-2' });
    await s2(ev('assistant-text', { text: 'keep me', partId: 'p1' }, 'b1'));
    await s2(ev('assistant-thinking', { dropPart: { partIds: ['other'] } }, 'bd'));
    await s2(ev('turn-complete', {}, 'bt'));
    expect(store.readEvents('s-2', CWD).map((e) => [e.type, looseData(e).text])).toEqual([['assistant-thinking', undefined], ['assistant-text', 'keep me'], ['turn-complete', undefined]]);
  });

  it('is not changed by the caller editing its event after handing it over', async () => {
    await store.create(HEADER);
    const delta = ev('assistant-text', { text: 'Hel', partId: 'p1' }, 'a1');
    await store.append(CWD, delta);
    delta.data.text = 'CORRUPTED'; delta.data.partId = 'poisoned';
    await appendAll(ev('assistant-text', { text: 'lo!', partId: 'p1' }, 'a2'), ev('turn-complete', {}, 't1'));
    expect(looseData(saved()[0])).toMatchObject({ text: 'Hello!', partId: 'p1' });
  });

  it('closing one chat saves its half-finished text, and quitting saves every chat\'s', async () => {
    await store.create(HEADER);
    await store.create({ ...HEADER, sessionId: 's-2' });
    await store.append(CWD, ev('assistant-text', { text: 'partial', partId: 'p1' }, 'a1'));
    await store.dispose('s-1');
    // A later delta with the same part id must open a NEW part, not glue onto the closed one.
    await appendAll(ev('assistant-text', { text: 'second', partId: 'p1' }, 'a2'), ev('turn-complete', {}, 't1'));
    expect(saved().filter((e) => e.type === 'assistant-text').map((e) => looseData(e).text)).toEqual(['partial', 'second']);

    await store.create({ ...HEADER, sessionId: 's-3' });
    await store.append(CWD, ev('assistant-text', { text: 'two', partId: 'p1' }, 'b1', 's-2'));
    await store.append(CWD, ev('assistant-text', { text: 'three', partId: 'p1' }, 'c1', 's-3'));
    await store.flushAll();
    expect(store.readEvents('s-2', CWD).map((e) => looseData(e).text)).toEqual(['two']);
    expect(store.readEvents('s-3', CWD).map((e) => looseData(e).text)).toEqual(['three']);
  });
});

describe('a failed turn and a failed write', () => {
  it('saves a session-error with only its user-facing fields, so no secret rides along', async () => {
    await store.create(HEADER);
    const shown = { text: 'Key rejected', errorCode: 'openrouter-key-rejected', errorKind: 'account', model: 'gpt-x', providerType: 'openai', usage: { inputTokens: 3, outputTokens: 1 } };
    await store.append(CWD, ev('session-error', { ...shown, authorization: 'Bearer sk-SECRET', requestHeaders: { 'x-api-key': 'sk-SECRET' } }, 'e1'));
    expect(saved().map((e) => [e.type, looseData(e)])).toEqual([['session-error', shown]]);
    expect(rawFile()).not.toContain('sk-SECRET');
  });

  it('caps a huge saved error text at 2,000 characters and leaves a short one alone', async () => {
    await store.create(HEADER);
    await appendAll(ev('session-error', { text: 'x'.repeat(50_000) }, 'e1'), ev('session-error', { text: 'short' }, 'e2'));
    const texts = saved().map((e) => String(looseData(e).text));
    expect(texts[0]).toHaveLength(2000);
    expect(texts[0].endsWith('…')).toBe(true);
    expect(texts[1]).toBe('short');
  });

  it('tries a write that fails once or twice again, and the event is saved', async () => {
    await store.create(HEADER);
    store.retryDelaysMs = [1, 1];
    const home = (store as any).home as NativeHome;
    const append = vi.spyOn(home, 'appendSessionLine').mockRejectedValueOnce(new Error('EBUSY')).mockRejectedValueOnce(new Error('EBUSY'));
    await store.append(CWD, ev('user-message', { text: 'kept' }, 'u1'));
    append.mockRestore();
    expect(saved()).toMatchObject([{ uuid: 'u1' }]);
    await expect(store.flushReferences('s-1', ['u1'])).resolves.toMatchObject({ ok: true });
  });

  it('does not wait on a full disk, and after one failure does not wait on later lines either', async () => {
    await store.create(HEADER);
    store.retryDelaysMs = [1, 1];
    const home = (store as any).home as NativeHome;
    const append = vi.spyOn(home, 'appendSessionLine').mockRejectedValue(Object.assign(new Error('full'), { code: 'ENOSPC' }));
    await expect(store.append(CWD, ev('user-message', { text: 'a' }, 'u1'))).rejects.toThrow('full');
    expect(append).toHaveBeenCalledTimes(1);
    append.mockRejectedValue(new Error('EBUSY'));
    await expect(store.append(CWD, ev('user-message', { text: 'b' }, 'u2'))).rejects.toThrow('EBUSY');
    expect(append).toHaveBeenCalledTimes(2);
    append.mockRestore();
  });
});

describe('markers that let a later turn point at saved text', () => {
  const fullRef = (uuid: string, anchor: string, start: number, end: number) =>
    ({ eventUuid: uuid, anchorUuid: anchor, type: 'assistant-text', partId: 'p1', start, end });

  it('hands back exact ranges for merged text only after it is on disk, and records them in the saved line', async () => {
    await store.create(HEADER);
    await appendAll(ev('assistant-text', { text: 'Hel', partId: 'p1' }, 'a1'), ev('assistant-text', { text: 'lo', partId: 'p1' }, 'a2'));
    await expect(store.flushReferences('s-1', ['a1', 'a2'])).resolves.toEqual({ ok: true, references: [fullRef('a1', 'a1', 0, 3), fullRef('a2', 'a1', 3, 5)] });
    expect(saved()[0]).toMatchObject({ uuid: 'a1', data: { text: 'Hello', deltaReferences: [{ eventUuid: 'a1', start: 0, end: 3 }, { eventUuid: 'a2', start: 3, end: 5 }] } });
    // Asking twice must not write the part twice.
    await store.flushReferences('s-1', ['a1']);
    expect(rawFile().split('\n').filter((l) => l.includes('"uuid":"a1"'))).toHaveLength(1);
    // An id the store never saw is refused.
    await expect(store.flushReferences('s-1', ['ghost'])).resolves.toEqual({ ok: false, reason: 'unknown-reference' });
  });

  it('refuses when the write failed, and closing the chat forgets its markers and failure flag even if the last write fails', async () => {
    await store.create(HEADER);
    store.retryDelaysMs = [];
    await store.append(CWD, ev('assistant-text', { text: 'lost', partId: 'p1' }, 'a1'));
    const home = (store as any).home as NativeHome;
    const spy = vi.spyOn(home, 'appendSessionLine').mockRejectedValue(new Error('disk'));
    await expect(store.flushReferences('s-1', ['a1'])).resolves.toEqual({ ok: false, reason: 'persistence-failed' });
    // A failed ordinary append also poisons the chat until it is closed.
    await expect(store.append(CWD, ev('user-message', { text: 'x' }, 'u9'))).rejects.toThrow('disk');
    expect((store as any).failed.has('s-1')).toBe(true);
    spy.mockRestore();
    await store.append(CWD, ev('assistant-text', { text: 'open', partId: 'p2' }, 'a5'));
    vi.spyOn(home, 'appendSessionLine').mockRejectedValueOnce(new Error('disk failed'));
    await expect(store.dispose('s-1')).rejects.toThrow('disk failed');
    expect((store as any).references.has('s-1')).toBe(false);
    expect((store as any).failed.has('s-1')).toBe(false);
    // The closed chat's unsaved part must not linger and break the quit-time save of every chat.
    expect((store as any).open.has('s-1')).toBe(false);
    await expect(store.flushAll()).resolves.toBeUndefined();
  });

  it('keeps a streamed part buffered and flagged when its save fails, so a later check cannot report success for lost text', async () => {
    await store.create(HEADER);
    store.retryDelaysMs = [];
    await store.append(CWD, ev('assistant-text', { text: 'kept', partId: 'p1' }, 'a1'));
    const home = (store as any).home as NativeHome;
    const append = home.appendSessionLine.bind(home);
    let broken = true;
    home.appendSessionLine = async (...args: any[]) => {
      if (broken) throw new Error('EBUSY');
      return (append as any)(...args);
    };
    // The turn boundary's save fails: the append throws...
    await expect(store.append(CWD, ev('turn-complete', { stopReason: 'end_turn' }, 't1'))).rejects.toThrow('EBUSY');
    // ...and a LATER check must not report success for the lost part.
    broken = false;
    await expect(store.flushReferences('s-1', ['a1'])).resolves.toEqual({ ok: false, reason: 'persistence-failed' });
    // The text was retried from the buffer and reached disk.
    expect(looseData(saved()[0])).toMatchObject({ text: 'kept', partId: 'p1' });
  });

  it('after an app restart, saved events can be pointed at again, and a live append still wins', async () => {
    await store.create(HEADER);
    await appendAll(
      ev('user-message', { text: 'hi' }, 'u1'),
      ev('assistant-text', { text: 'Hel', partId: 'p1' }, 'a1'), ev('assistant-text', { text: 'lo', partId: 'p1' }, 'a2'),
      ev('turn-complete', { stopReason: 'end_turn' }, 't1'),
    );
    const reopened = new SessionStore(new NativeHome(root));
    await expect(reopened.flushReferences('s-1', ['u1'])).resolves.toEqual({ ok: false, reason: 'unknown-reference' });
    reopened.hydrateReferences('s-1', reopened.readEvents('s-1', CWD));
    await expect(reopened.flushReferences('s-1', ['u1', 'a1', 'a2'])).resolves.toEqual({
      ok: true,
      references: [{ eventUuid: 'u1', anchorUuid: 'u1', type: 'user-message', start: 0, end: JSON.stringify({ text: 'hi' }).length }, fullRef('a1', 'a1', 0, 3), fullRef('a2', 'a1', 3, 5)],
    });
    await reopened.append(CWD, ev('user-message', { text: 'again' }, 'u2'));
    reopened.hydrateReferences('s-1', reopened.readEvents('s-1', CWD));
    await expect(reopened.flushReferences('s-1', ['u2'])).resolves.toMatchObject({ ok: true, references: [{ eventUuid: 'u2', end: JSON.stringify({ text: 'again' }).length }] });
  });

  it('does not trust damaged range notes on disk: bad ones are skipped, old chats without them fall back to the whole part', () => {
    const base = (refs: any) => ev('assistant-text', { text: 'Hello', partId: 'p1', deltaReferences: refs }, 'a1');
    const good = [{ eventUuid: 'a1', start: 0, end: 3 }, { eventUuid: 'a2', start: 3, end: 5 }];
    expect(validatedDeltaReferences(base(good))).toEqual(good);
    const bad: any[] = [
      [{ eventUuid: 'a1', start: 0, end: 3 }],                                   // does not reach the end
      [{ eventUuid: 'a1', start: 0, end: 3 }, { eventUuid: 'a1', start: 3, end: 5 }], // repeated id
      [{ eventUuid: 'a1', start: 1, end: 5 }],                                   // gap at the start
      [{ eventUuid: 'zz', start: 0, end: 5 }],                                   // first is not the anchor
      [{ eventUuid: 'a1', start: 0, end: 9 }],                                   // beyond the text
      [{ eventUuid: 'a1', start: 0, end: 3.5 }], 'junk', [],
    ];
    for (const refs of bad) expect(validatedDeltaReferences(base(refs))).toBeNull();

    const s = new SessionStore(new NativeHome(root));
    s.hydrateReferences('s-1', [base(bad[0]), ev('assistant-text', { text: 'Old', partId: 'p2' }, 'legacy')]);
    return expect(s.flushReferences('s-1', ['a1', 'legacy'])).resolves.toEqual({ ok: false, reason: 'unknown-reference' })
      .then(() => expect(s.flushReferences('s-1', ['legacy'])).resolves.toMatchObject({ ok: true, references: [{ eventUuid: 'legacy', start: 0, end: 3 }] }));
  });
});

describe('the Resume list', () => {
  it('lists newest chats with header details, hides helper chats unless asked, and reads the same a second time', async () => {
    await store.create(HEADER);
    await store.append(CWD, ev('user-message', { text: 'first prompt becomes the title' }, 'u1'));
    await store.create({ ...HEADER, sessionId: 's-2', title: 'Explicit', sessionKind: 'specialist', parentSessionId: 's-1', agentType: 'explorer' });
    // A one-sided marker must not leak a child into the default list.
    await store.create({ ...HEADER, sessionId: 's-3', parentSessionId: 's-1' });
    await store.create({ ...HEADER, sessionId: 's-4', sessionKind: 'specialist' });

    expect((await store.listAsync()).map((r) => r.sessionId)).toEqual(['s-1']);
    expect((await store.listAsync())[0]).toMatchObject({ cwd: CWD, harnessId: 'chat', title: 'first prompt becomes the title' });
    expect((await store.listAsync({ includeChildren: true })).map((r) => r.sessionId).sort()).toEqual(['s-1', 's-2', 's-3', 's-4']);
    // A second read (served from the remembered rows) must give the same answer.
    expect(await store.listAsync()).toEqual(await store.listAsync());
    expect((await store.listAsync()).map((r) => r.sessionId)).toEqual(['s-1']);
    expect(store.readHeader('s-2', CWD)).toMatchObject({ parentSessionId: 's-1', agentType: 'explorer' });
  });

  it('names a chat on one line when its opening message has line breaks', async () => {
    await store.create(HEADER);
    await store.append(CWD, ev('user-message', { text: 'Dear Sam,\n\n\tThe roof leaks' }, 'u1'));
    expect((await store.listAsync())[0].title).toBe('Dear Sam, The roof leaks');
  });

  it('names a chat from its header, else its opening words (path shortened, cut at 60), and openingTitle agrees', async () => {
    await store.create(HEADER);
    await store.append(CWD, ev('user-message', { text: 'Please inspect src/components/SessionBrowser.tsx before continuing' }, 'u1'));
    expect((await store.listAsync())[0].title).toBe('Please inspect SessionBrowser.tsx before continuing');
    expect(await store.openingTitle('s-1', CWD)).toBe((await store.listAsync())[0].title);
    expect(await store.openingTitle('no-such-session', CWD)).toBeUndefined();

    const long = 'x'.repeat(48) + ' src/components/SessionBrowser.tsx';
    await store.create({ ...HEADER, sessionId: 's-2' });
    await store.append(CWD, ev('user-message', { text: long }, 'u2', 's-2'));
    const excerpt = (await store.listAsync()).find((r) => r.sessionId === 's-2')!.title!;
    expect(excerpt).toBe(long.replace('src/components/SessionBrowser.tsx', 'SessionBrowser.tsx').slice(0, 60));
    expect(excerpt).toHaveLength(60);

    await store.create({ ...HEADER, sessionId: 's-3', title: 'Header wins' });
    await store.append(CWD, ev('user-message', { text: 'src/internal.ts' }, 'u3', 's-3'));
    expect((await store.listAsync()).find((r) => r.sessionId === 's-3')!.title).toBe('Header wins');
  });

  it('ignores a broken step limit in the header on every read path, and an old header without newer fields still opens', async () => {
    await store.create({ ...HEADER, stepGuard: 'bad' as any });
    await store.create({ ...HEADER, sessionId: 'old-1' });
    expect(store.readHeader('s-1', CWD)).toEqual(HEADER);
    expect(await store.readHeaderAsync('s-1', CWD)).toEqual(HEADER);
    expect((await store.listAsync()).find((r) => r.sessionId === 's-1')).not.toHaveProperty('stepGuard');
    expect(store.readHeader('old-1', CWD)).toEqual({ ...HEADER, sessionId: 'old-1' });
  });

  it('skips hand-damaged files: foreign or wrong-id headers, junk lines after a good header, bad step limits', async () => {
    const write = (id: string, lines: unknown[]) => {
      const file = store.transcriptPath(id, CWD);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n');
    };
    write('ok-1', [{ ...HEADER, sessionId: 'ok-1' }, 'not json at all', 42, { nothing: 1 }, { type: 7 }, ev('user-message', { text: 'real' }, 'u1', 'ok-1')]);
    write('v2', [{ ...HEADER, sessionId: 'v2', v: 2 }]);
    write('liar', [{ ...HEADER, sessionId: 'someone-else' }]);
    write('zero', [{ ...HEADER, sessionId: 'zero', stepGuard: 0 }]);
    write('frac', [{ ...HEADER, sessionId: 'frac', stepGuard: 1.5 }]);
    write('good', [{ ...HEADER, sessionId: 'good', stepGuard: 20 }]);
    expect(store.readEvents('ok-1', CWD).map((e) => e.uuid)).toEqual(['u1']);
    expect((await store.listAsync()).map((r) => r.sessionId).sort()).toEqual(['frac', 'good', 'ok-1', 'zero']);
    expect(store.readHeader('zero', CWD)).not.toHaveProperty('stepGuard');
    expect(store.readHeader('frac', CWD)).not.toHaveProperty('stepGuard');
    expect(store.readHeader('good', CWD)?.stepGuard).toBe(20);
    expect(store.readHeader('v2', CWD)).toBeNull();
    expect(store.readHeader('liar', CWD)).toBeNull();
  });

  it('knows which ids are saved chats from the folder alone, in any project', async () => {
    expect(store.has('s-1')).toBe(false);
    await store.create(HEADER);
    expect(store.has('s-1')).toBe(true);
    expect(store.has('never-existed')).toBe(false);
  });
});

// WHY: a hand-edited or torn line with a type and id but no payload used to crash resume for that chat.
describe('a saved line with no payload', () => {
  it('is read as an empty payload everywhere instead of crashing', async () => {
    expect(looseData(noData('user-message', 'u1'))).toEqual({});
    expect(validatedDeltaReferences(noData('assistant-text', 'u1'))).toBeNull();
    expect(() => store.hydrateReferences('s-1', [noData('user-message', 'u1'), noData('assistant-text', 'u2')])).not.toThrow();
    await store.create(HEADER);
    await expect(store.append(CWD, noData('user-message', 'u1'))).resolves.toBeUndefined();

    // Rebuilding the model's memory treats it exactly like an empty-payload anchor.
    const run = (anchor: any) => {
      const ref = { eventUuid: 'tail', anchorUuid: 'tail', type: 'user-message', start: 0, end: 2 };
      const old = malformedEv('user-message', { text: 'old' }, { uuid: 'old', sessionId: 's-1', timestamp: 0 });
      const record: any = { v: 1, generation: 1, sourceRevision: 2, resumeFrom: ref, coveredThrough: { ...ref, eventUuid: 'old', anchorUuid: 'old', end: JSON.stringify(old.data).length } };
      const marker: any = malformedEv('compact-summary', { summary: 'memory', compactionRecord: record }, { uuid: 'sum', sessionId: 's-1', timestamp: 0 });
      record.sourceDigest = compactionSourceDigest([old, anchor], 'memory', record);
      return restorePortableHistory([old, anchor, marker]);
    };
    const withEmpty = malformedEv('user-message', {}, { uuid: 'tail', sessionId: 's-1', timestamp: 0 });
    expect(run(noData('user-message', 'tail'))).toEqual(run(withEmpty));

    // Publishing and restoring accepted history does the same.
    const transcript = path.join(root, 'session.jsonl');
    const publish = async (line: object, tag: string) => {
      fs.writeFileSync(transcript, [JSON.stringify({ v: 1, sessionId: 's' }), JSON.stringify(line), ''].join('\n'));
      const ah = new AcceptedHistoryStore(path.join(root, `ud-${tag}`));
      const revision = await ah.invalidate('s', 'history-mutation');
      const published = await ah.publish({
        sessionId: 's', transcriptPath: transcript, binding: 'b', assemblyDigest: 'a', revision,
        references: [{ eventUuid: 'u1', anchorUuid: 'u1', type: 'user-message', start: 0, end: 2 }],
        messages: [{ role: 'user', content: '' }] as any,
      });
      const restored = published.ok ? await ah.restore({ sessionId: 's', transcriptPath: transcript, binding: 'b', assemblyDigest: 'a' }) : published;
      return { published, restored };
    };
    const base = { type: 'user-message', sessionId: 's', uuid: 'u1', timestamp: 0 };
    expect(await publish(base, 'a')).toEqual(await publish({ ...base, data: {} }, 'b'));
  });
});
