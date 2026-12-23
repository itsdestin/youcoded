// SessionStore, native session JSONL: line 1 header, then transcript events, deltas coalesced per partId.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { NativeHome } from '../src/main/native-home';
import { SessionStore, type NativeSessionHeader } from '../src/main/harness/session-store';
import { looseData } from '../src/shared/types';

const HEADER: NativeSessionHeader = {
  v: 1,
  sessionId: 's-1',
  harnessId: 'chat',
  binding: { providerId: 'openrouter', modelId: 'meta-llama/llama-3-8b' },
  cwd: 'C:/Users/x/proj',
  createdAt: 1720600000000,
};
const ev = (type: string, data: any, uuid: string) => ({
  type,
  sessionId: 's-1',
  uuid,
  timestamp: 1720600001000,
  data,
});

describe('SessionStore', () => {
  let root: string;
  let store: SessionStore;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-sstore-'));
    store = new SessionStore(new NativeHome(root));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('create writes the header as line 1; readHeader round-trips', async () => {
    await store.create(HEADER);
    expect(store.readHeader('s-1', HEADER.cwd)).toEqual(HEADER);
  });

  it('normalizes malformed stepGuard on every header read path', async () => {
    await store.create({ ...HEADER, stepGuard: 'bad' as any });
    expect(store.readHeader('s-1', HEADER.cwd)).toEqual(HEADER);
    expect(await store.listAsync()).toEqual([expect.objectContaining({ sessionId: 's-1' })]);
    expect((await store.listAsync())[0]).not.toHaveProperty('stepGuard');
  });

  it('lists a derived title and hides a specialist child unless asked for', async () => {
    await store.create(HEADER);
    await store.append(HEADER.cwd, { type: 'user-message', sessionId: 's-1', uuid: 'u1', timestamp: 1, data: { text: 'first prompt becomes the title' } } as any);
    await store.create({ ...HEADER, sessionId: 's-2', title: 'Explicit', sessionKind: 'specialist', parentSessionId: 's-1' } as any);
    expect((await store.listAsync()).map((r) => r.sessionId)).toEqual(['s-1']);
    expect((await store.listAsync({ includeChildren: true })).map((r) => r.sessionId).sort()).toEqual(['s-1', 's-2']);
    expect((await store.listAsync())[0].title).toBe('first prompt becomes the title');
  });

  it('derives a one-line title from a message with line breaks', async () => {
    await store.create(HEADER);
    await store.append(HEADER.cwd, { type: 'user-message', sessionId: 's-1', uuid: 'u1', timestamp: 1, data: { text: 'Dear Sam,\n\n\tThe roof leaks' } } as any);
    expect((await store.listAsync())[0].title).toBe('Dear Sam, The roof leaks');
  });

  it('returns an exact successful-persistence barrier for coalesced ranges under the first UUID', async () => {
    await store.create(HEADER);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'Hel', partId: 'p1' }, 'a1') as any);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'lo', partId: 'p1' }, 'a2') as any);

    await expect(store.flushReferences('s-1', ['a1', 'a2'])).resolves.toEqual({
      ok: true,
      references: [
        { eventUuid: 'a1', anchorUuid: 'a1', type: 'assistant-text', partId: 'p1', start: 0, end: 3 },
        { eventUuid: 'a2', anchorUuid: 'a1', type: 'assistant-text', partId: 'p1', start: 3, end: 5 },
      ],
    });
    expect(store.readEvents('s-1', HEADER.cwd)[0]).toMatchObject({ uuid: 'a1', data: { text: 'Hello', deltaReferences: [
      { eventUuid: 'a1', start: 0, end: 3 },
      { eventUuid: 'a2', start: 3, end: 5 },
    ] } });
  });

  it('flushReferences resolves a coalesced tail endpoint only after its anchor is on disk', async () => {
    await store.create(HEADER);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'Hel', partId: 'p1' }, 'a1') as any);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'lo', partId: 'p1' }, 'a2') as any);
    const refs = await store.flushReferences('s-1', ['a1', 'a2']);
    expect(refs).toEqual({ ok: true, references: [
      { eventUuid: 'a1', anchorUuid: 'a1', type: 'assistant-text', partId: 'p1', start: 0, end: 3 },
      { eventUuid: 'a2', anchorUuid: 'a1', type: 'assistant-text', partId: 'p1', start: 3, end: 5 },
    ] });
    expect(fs.readFileSync(store.transcriptPath('s-1', HEADER.cwd), 'utf8').split('\n').filter(Boolean).filter(line => JSON.parse(line).uuid === 'a1')).toHaveLength(1);
  });

  it('transcriptPath names the file the store actually appended to', async () => {
    await store.create(HEADER);
    await store.append(HEADER.cwd, ev('user-message', { text: 'hi' }, 'u1') as any);
    const file = store.transcriptPath('s-1', HEADER.cwd);
    expect(fs.existsSync(file)).toBe(true);
    expect(fs.readFileSync(file, 'utf8')).toContain('"text":"hi"');
  });

  it('hydrateReferences makes a PREVIOUS process\'s persisted events referenceable again', async () => {
    await store.create(HEADER);
    await store.append(HEADER.cwd, ev('user-message', { text: 'hi' }, 'u1') as any);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'Hel', partId: 'p1' }, 'a1') as any);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'lo', partId: 'p1' }, 'a2') as any);
    await store.append(HEADER.cwd, ev('turn-complete', { stopReason: 'end_turn' }, 't1') as any);

    // A fresh instance is a fresh process: its reference map has never seen
    // these uuids, so a resumed session could not publish without hydration.
    const reopened = new SessionStore(new NativeHome(root));
    await expect(reopened.flushReferences('s-1', ['u1', 'a1'])).resolves.toEqual({ ok: false, reason: 'unknown-reference' });

    reopened.hydrateReferences('s-1', reopened.readEvents('s-1', HEADER.cwd));
    await expect(reopened.flushReferences('s-1', ['u1', 'a1', 'a2'])).resolves.toEqual({
      ok: true,
      references: [
        { eventUuid: 'u1', anchorUuid: 'u1', type: 'user-message', start: 0, end: JSON.stringify({ text: 'hi' }).length },
        { eventUuid: 'a1', anchorUuid: 'a1', type: 'assistant-text', partId: 'p1', start: 0, end: 3 },
        { eventUuid: 'a2', anchorUuid: 'a1', type: 'assistant-text', partId: 'p1', start: 3, end: 5 },
      ],
    });
    // A live append in THIS process still wins over the hydrated copy.
    await reopened.append(HEADER.cwd, ev('user-message', { text: 'again' }, 'u2') as any);
    reopened.hydrateReferences('s-1', reopened.readEvents('s-1', HEADER.cwd));
    const after = await reopened.flushReferences('s-1', ['u2']);
    expect(after).toEqual({ ok: true, references: [{ eventUuid: 'u2', anchorUuid: 'u2', type: 'user-message', start: 0, end: JSON.stringify({ text: 'again' }).length }] });
  });

  it('refuses a reference barrier when the underlying flush failed', async () => {
    await store.create(HEADER);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'lost', partId: 'p1' }, 'a1') as any);
    const home = (store as any).home;
    const append = home.appendSessionLine.bind(home);
    home.appendSessionLine = async (...args: any[]) => {
      if (args[2]?.uuid === 'a1') throw new Error('disk');
      return append(...args);
    };
    await expect(store.flushReferences('s-1', ['a1'])).resolves.toEqual({ ok: false, reason: 'persistence-failed' });
  });

  it('a write that fails once or twice is tried again and the event is saved', async () => {
    await store.create(HEADER);
    store.retryDelaysMs = [1, 1];
    const home = (store as any).home as NativeHome;
    const append = vi.spyOn(home, 'appendSessionLine').mockRejectedValueOnce(new Error('EBUSY')).mockRejectedValueOnce(new Error('EBUSY'));
    await store.append(HEADER.cwd, ev('user-message', { text: 'kept' }, 'u1') as any);
    append.mockRestore();
    expect(store.readEvents('s-1', HEADER.cwd)).toMatchObject([{ uuid: 'u1' }]);
    await expect(store.flushReferences('s-1', ['u1'])).resolves.toMatchObject({ ok: true });
  });

  it('a full disk is not waited on, and after one failure later lines are not waited on either', async () => {
    await store.create(HEADER);
    store.retryDelaysMs = [1, 1];
    const home = (store as any).home as NativeHome;
    const append = vi.spyOn(home, 'appendSessionLine').mockRejectedValue(Object.assign(new Error('full'), { code: 'ENOSPC' }));
    await expect(store.append(HEADER.cwd, ev('user-message', { text: 'a' }, 'u1') as any)).rejects.toThrow('full');
    expect(append).toHaveBeenCalledTimes(1);
    append.mockRejectedValue(new Error('EBUSY'));
    await expect(store.append(HEADER.cwd, ev('user-message', { text: 'b' }, 'u2') as any)).rejects.toThrow('EBUSY');
    expect(append).toHaveBeenCalledTimes(2);
    append.mockRestore();
  });

  it('keeps a streamed part buffered and flagged when its flush write fails', async () => {
    await store.create(HEADER);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'kept', partId: 'p1' }, 'a1') as any);
    const home = (store as any).home;
    const append = home.appendSessionLine.bind(home);
    let broken = true;
    home.appendSessionLine = async (...args: any[]) => {
      if (broken) throw new Error('EBUSY');
      return append(...args);
    };
    // The turn boundary's flush fails: the append throws...
    await expect(store.append(HEADER.cwd, ev('turn-complete', { stopReason: 'end_turn' }, 't1') as any)).rejects.toThrow('EBUSY');
    // ...and a LATER barrier must not report success for the lost part.
    broken = false;
    await expect(store.flushReferences('s-1', ['a1'])).resolves.toEqual({ ok: false, reason: 'persistence-failed' });
    // The text was retried from the buffer and reached disk.
    const events = store.readEvents('s-1', HEADER.cwd);
    expect((events[0] as any).data).toMatchObject({ text: 'kept', partId: 'p1' });
  });

  it('coalesces same-partId text deltas into ONE persisted event with concatenated text', async () => {
    await store.create(HEADER);
    await store.append(HEADER.cwd, ev('user-message', { text: 'hi' }, 'u1') as any);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'Hel', partId: 'p1' }, 'a1') as any);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'lo!', partId: 'p1' }, 'a2') as any);
    await store.append(HEADER.cwd, ev('turn-complete', { stopReason: 'end_turn' }, 't1') as any); // flushes the open part
    const events = store.readEvents('s-1', HEADER.cwd);
    expect(events.map((e: any) => e.type)).toEqual(['user-message', 'assistant-text', 'turn-complete']);
    expect((events[1] as any).data).toMatchObject({ text: 'Hello!', partId: 'p1' });
  });

  // Persisted so a chat that ended in a provider error does not reopen looking cut off; only the fields the
  // red note shows are saved.
  it('persists a session-error with only its user-facing fields (no secrets ride along)', async () => {
    await store.create(HEADER);
    await store.append(HEADER.cwd, ev('session-error', {
      text: 'Key rejected', errorCode: 'openrouter-key-rejected', errorKind: 'account',
      model: 'gpt-x', providerType: 'openai', usage: { inputTokens: 3, outputTokens: 1 },
      authorization: 'Bearer sk-SECRET', requestHeaders: { 'x-api-key': 'sk-SECRET' },
    }, 'e1') as any);
    const events = store.readEvents('s-1', HEADER.cwd);
    expect(events.map((e: any) => e.type)).toEqual(['session-error']);
    expect((events[0] as any).data).toEqual({
      text: 'Key rejected', errorCode: 'openrouter-key-rejected', errorKind: 'account',
      model: 'gpt-x', providerType: 'openai', usage: { inputTokens: 3, outputTokens: 1 },
    });
    expect(JSON.stringify(events)).not.toContain('sk-SECRET');
  });

  it('caps a huge saved error text at 2,000 characters with an ellipsis', async () => {
    await store.create(HEADER);
    await store.append(HEADER.cwd, ev('session-error', { text: 'x'.repeat(50_000) }, 'e1') as any);
    const text = (store.readEvents('s-1', HEADER.cwd)[0] as any).data.text as string;
    expect(text).toHaveLength(2000);
    expect(text.endsWith('…')).toBe(true);
    await store.append(HEADER.cwd, ev('session-error', { text: 'short' }, 'e2') as any);
    expect((store.readEvents('s-1', HEADER.cwd)[1] as any).data.text).toBe('short');
  });

  // session-error is a turn boundary: it must flush the open part (the partial
  // assistant text the user already saw live) BEFORE its own line, so order matches live.
  it('session-error flushes the open part first, then is saved after it', async () => {
    await store.create(HEADER);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'Hel', partId: 'p1' }, 'a1') as any);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'lo!', partId: 'p1' }, 'a2') as any);
    await store.append(HEADER.cwd, ev('session-error', { text: 'boom' }, 'e1') as any);
    const events = store.readEvents('s-1', HEADER.cwd);
    expect(events.map((e: any) => e.type)).toEqual(['assistant-text', 'session-error']);
    expect((events[0] as any).data).toMatchObject({ text: 'Hello!', partId: 'p1' });
  });

  it('never persists a watchdog stall-warning heartbeat (text-less, partId-less assistant-thinking)', async () => {
    await store.create(HEADER);
    await store.append(HEADER.cwd, ev('user-message', { text: 'hi' }, 'u1') as any);
    await store.append(HEADER.cwd, ev('assistant-thinking', { stallWarning: { retryInMs: 15000, willRetry: true } }, 'w1') as any);
    await store.append(HEADER.cwd, ev('assistant-thinking', {}, 'w2') as any); // the clear heartbeat
    const events = store.readEvents('s-1', HEADER.cwd);
    // Only the user message survives — both watchdog heartbeats are display-only.
    expect(events.map((e: any) => e.type)).toEqual(['user-message']);
  });

  it('drops a usage progress heartbeat without flushing an open text part or writing JSONL', async () => {
    await store.create(HEADER);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'Hel', partId: 'p1' }, 'a1') as any);
    await store.append(HEADER.cwd, ev('assistant-thinking', { usageProgress: {
      inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0.01,
    } }, 'progress') as any);
    expect(fs.readFileSync(store.transcriptPath('s-1', HEADER.cwd), 'utf8')).not.toContain('progress');
    expect(store.readEvents('s-1', HEADER.cwd)).toEqual([]);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'lo', partId: 'p1' }, 'a2') as any);
    await store.append(HEADER.cwd, ev('turn-complete', { stopReason: 'end_turn' }, 't1') as any);
    expect(store.readEvents('s-1', HEADER.cwd).map((e) => e.type)).toEqual(['assistant-text', 'turn-complete']);
    expect(looseData(store.readEvents('s-1', HEADER.cwd)[0]).text).toBe('Hello');
  });

  // A watchdog heartbeat is display-only but — unlike session-error — is NOT a
  // turn boundary, so it must leave the open streaming part buffered (the stream
  // may resume the same partId), not flush it early.
  it('a stall-warning heartbeat does NOT flush the open streaming part', async () => {
    await store.create(HEADER);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'Hel', partId: 'p1' }, 'a1') as any);
    await store.append(HEADER.cwd, ev('assistant-thinking', { stallWarning: { retryInMs: 15000, willRetry: false } }, 'w1') as any);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'lo!', partId: 'p1' }, 'a2') as any);
    await store.append(HEADER.cwd, ev('turn-complete', { stopReason: 'end_turn' }, 't1') as any);
    const events = store.readEvents('s-1', HEADER.cwd);
    // The heartbeat did not split the part — both deltas coalesced into one.
    expect(events.map((e: any) => e.type)).toEqual(['assistant-text', 'turn-complete']);
    expect((events[0] as any).data).toMatchObject({ text: 'Hello!', partId: 'p1' });
  });

  // The parked-turn card is display-only in exactly the same way the stall
  // warning is: not persisted, and NOT a turn boundary. This matters more than
  // it did before — a parked turn's stream may still resume into the same part.
  it('a stalled card heartbeat is not persisted and does NOT flush the open part', async () => {
    await store.create(HEADER);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'Hel', partId: 'p1' }, 'a1') as any);
    await store.append(HEADER.cwd, ev('assistant-thinking', { stalled: true }, 'w1') as any);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'lo!', partId: 'p1' }, 'a2') as any);
    await store.append(HEADER.cwd, ev('turn-complete', { stopReason: 'end_turn' }, 't1') as any);
    const events = store.readEvents('s-1', HEADER.cwd);
    expect(events.map((e: any) => e.type)).toEqual(['assistant-text', 'turn-complete']);
    expect((events[0] as any).data).toMatchObject({ text: 'Hello!', partId: 'p1' });
  });

  it('a retry drop tombstones abandoned text and reasoning before replay, including reused part ids', async () => {
    await store.create(HEADER);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'abandoned', partId: 'text-0' }, 'a1') as any);
    await store.append(HEADER.cwd, ev('assistant-thinking', { text: 'old thought', partId: 'reasoning-0' }, 'r1') as any);
    await store.append(HEADER.cwd, ev('assistant-thinking', { dropPart: { partIds: ['text-0', 'reasoning-0'] } }, 'd1') as any);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'replacement', partId: 'text-0' }, 'a2') as any);
    await store.append(HEADER.cwd, ev('turn-complete', { stopReason: 'end_turn' }, 't1') as any);
    const replay = store.readEvents('s-1', HEADER.cwd);
    // WHY: a reasoning event can flush the earlier text to JSONL; the durable
    // tombstone must still precede replacement so replay removes that part.
    const drop = replay.findIndex(e => looseData(e).dropPart);
    expect(drop).toBeGreaterThan(0);
    expect(looseData(replay[drop]).dropPart!.partIds).toEqual(['text-0', 'reasoning-0']);
    expect(replay.slice(drop + 1).filter(e => e.type === 'assistant-text').map(e => looseData(e).text)).toEqual(['replacement']);
    expect(replay.slice(drop + 1).some(e => looseData(e).text === 'old thought')).toBe(false);
  });

  it('dropPart discards the buffered open part instead of writing it', async () => {
    // Manual Retry: the abandoned half-sentence must never reach the JSONL, or
    // a resume would replay text the user watched disappear.
    await store.create(HEADER);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'Now I will', partId: 'p1' }, 'a1') as any);
    await store.append(HEADER.cwd, ev('assistant-thinking', { dropPart: { partIds: ['p1'] } }, 'd1') as any);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'recovered', partId: 'p2' }, 'a2') as any);
    await store.append(HEADER.cwd, ev('turn-complete', { stopReason: 'end_turn' }, 't1') as any);
    const events = store.readEvents('s-1', HEADER.cwd);
    expect(events.map((e: any) => e.type)).toEqual(['assistant-thinking', 'assistant-text', 'turn-complete']);
    expect((events[0] as any).data.dropPart).toEqual({ partIds: ['p1'] });
    expect((events[1] as any).data).toMatchObject({ text: 'recovered', partId: 'p2' });
  });

  it('dropPart for a DIFFERENT partId leaves the open part alone', async () => {
    await store.create(HEADER);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'keep me', partId: 'p1' }, 'a1') as any);
    await store.append(HEADER.cwd, ev('assistant-thinking', { dropPart: { partIds: ['other'] } }, 'd1') as any);
    await store.append(HEADER.cwd, ev('turn-complete', { stopReason: 'end_turn' }, 't1') as any);
    const events = store.readEvents('s-1', HEADER.cwd);
    expect(events.map((e: any) => e.type)).toEqual(['assistant-thinking', 'assistant-text', 'turn-complete']);
    expect((events[0] as any).data.dropPart).toEqual({ partIds: ['other'] });
    expect((events[1] as any).data).toMatchObject({ text: 'keep me', partId: 'p1' });
  });

  // A manual Retry re-runs the step and the SDK's fallback partId ('text-0') repeats, so dropPart must clear
  // the buffer or the new delta is appended to the abandoned one.
  it('a same-partId delta after dropPart persists only the new text, not the concatenation (live defect repro)', async () => {
    await store.create(HEADER);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'Now I will dispatch', partId: 'p1' }, 'a1') as any);
    await store.append(HEADER.cwd, ev('assistant-thinking', { dropPart: { partIds: ['p1'] } }, 'd1') as any);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'recovered', partId: 'p1' }, 'a2') as any);
    await store.append(HEADER.cwd, ev('turn-complete', { stopReason: 'end_turn' }, 't1') as any);
    const events = store.readEvents('s-1', HEADER.cwd);
    expect(events.map((e: any) => e.type)).toEqual(['assistant-thinking', 'assistant-text', 'turn-complete']);
    expect((events[0] as any).data.dropPart).toEqual({ partIds: ['p1'] });
    expect((events[1] as any).data).toMatchObject({ text: 'recovered', partId: 'p1' });
  });

  it('persists a retry exclusion after the abandoned part already flushed to disk', async () => {
    await store.create(HEADER);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'abandoned', partId: 'p1' }, 'a1') as any);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'also abandoned', partId: 'p2' }, 'a2') as any);
    await store.append(HEADER.cwd, ev('assistant-thinking', { dropPart: { partIds: ['p1', 'p2'] } }, 'drop') as any);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'replacement', partId: 'p1' }, 'a3') as any);
    await store.append(HEADER.cwd, ev('turn-complete', {}, 'done') as any);
    expect(store.readEvents('s-1', HEADER.cwd).map(e => [e.uuid, e.type]))
      .toEqual([['a1', 'assistant-text'], ['drop', 'assistant-thinking'],
        ['a3', 'assistant-text'], ['done', 'turn-complete']]);
  });

  it('never persists a toolPreparing heartbeat, and does not flush the open part', async () => {
    // Partial tool arguments must not reach the JSONL (a resume would replay a half-written file). The filter
    // keys off "assistant-thinking with no text and no partId", so adding a field to that event breaks it.
    await store.create(HEADER);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'Writing', partId: 'p1' }, 'u-1') as any);
    await store.append(HEADER.cwd, ev('assistant-thinking', {
      toolPreparing: { toolCallId: 'c1', toolName: 'Write', chars: 512 },
    }, 'u-2') as any);
    await store.append(HEADER.cwd, ev('assistant-text', { text: ' a file', partId: 'p1' }, 'u-3') as any);
    await store.append(HEADER.cwd, ev('turn-complete', {}, 'u-4') as any);

    const events = store.readEvents('s-1', HEADER.cwd);
    expect(events.some((e: any) => e.data?.toolPreparing)).toBe(false);
    // The open p1 part was NOT flushed by the heartbeat: both halves coalesced
    // into ONE persisted assistant-text.
    const texts = events.filter((e: any) => e.type === 'assistant-text');
    expect(texts).toHaveLength(1);
    expect((texts[0] as any).data.text).toBe('Writing a file');
  });

  it('a new partId flushes the previous open part', async () => {
    await store.create(HEADER);
    await store.append(HEADER.cwd, ev('assistant-thinking', { text: 'thi', partId: 'r1' }, 'r1a') as any);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'Answer', partId: 'p1' }, 'a1') as any);
    await store.append(HEADER.cwd, ev('turn-complete', {}, 't1') as any);
    const types = store.readEvents('s-1', HEADER.cwd).map((e: any) => e.type);
    expect(types).toEqual(['assistant-thinking', 'assistant-text', 'turn-complete']);
  });

  it('readEvents dedups by uuid', async () => {
    await store.create(HEADER);
    await store.append(HEADER.cwd, ev('user-message', { text: 'hi' }, 'u1') as any);
    await store.append(HEADER.cwd, ev('user-message', { text: 'hi' }, 'u1') as any); // double-append
    expect(store.readEvents('s-1', HEADER.cwd)).toHaveLength(1);
  });

  it('list surfaces sessions with header metadata for the Resume Browser', async () => {
    await store.create(HEADER);
    await store.append(HEADER.cwd, ev('user-message', { text: 'hi' }, 'u1') as any);
    const list = await store.listAsync();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ sessionId: 's-1', cwd: 'C:/Users/x/proj', harnessId: 'chat' });
  });

  it('shortens path tokens in the raw 60-character excerpt but preserves header title precedence', async () => {
    await store.create(HEADER);
    await store.append(HEADER.cwd, ev('user-message', { text: 'Please inspect src/components/SessionBrowser.tsx before continuing' }, 'u1') as any);
    expect((await store.listAsync())[0].title).toBe('Please inspect SessionBrowser.tsx before continuing');

    const long = 'x'.repeat(48) + ' src/components/SessionBrowser.tsx';
    await store.create({ ...HEADER, sessionId: 's-2' });
    await store.append(HEADER.cwd, { ...ev('user-message', { text: long }, 'u2'), sessionId: 's-2' } as any);
    const excerpt = (await store.listAsync()).find((row) => row.sessionId === 's-2')!.title!;
    expect(excerpt).toBe((long.replace('src/components/SessionBrowser.tsx', 'SessionBrowser.tsx')).slice(0, 60));
    expect(excerpt).toHaveLength(60);

    await store.create({ ...HEADER, sessionId: 's-3', title: 'Header wins' });
    await store.append(HEADER.cwd, { ...ev('user-message', { text: 'src/internal.ts' }, 'u3'), sessionId: 's-3' } as any);
    expect((await store.listAsync()).find((row) => row.sessionId === 's-3')!.title).toBe('Header wins');
  });

  it('derives a title from the first user message when the header has none', async () => {
    await store.create(HEADER);
    await store.append(HEADER.cwd, ev('user-message', { text: 'explain quantum tunneling to me' }, 'u1') as any);
    expect((await store.listAsync())[0].title).toBe('explain quantum tunneling to me');
  });

  it('openingTitle gives one session the same name its Resume row shows', async () => {
    await store.create(HEADER);
    await store.append(HEADER.cwd, ev('user-message', { text: 'explain quantum tunneling to me' }, 'u1') as any);
    expect(await store.openingTitle('s-1', HEADER.cwd)).toBe((await store.listAsync())[0].title);
    expect(await store.openingTitle('no-such-session', HEADER.cwd)).toBeUndefined();
  });

  it('dispose releases reference and failure bookkeeping even when its final flush fails', async () => {
    await store.create(HEADER);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'partial', partId: 'p1' }, 'a1') as any);
    (store as any).failed.add('s-1');
    const home = (store as any).home as NativeHome;
    store.retryDelaysMs = [];
    const append = vi.spyOn(home, 'appendSessionLine').mockRejectedValueOnce(new Error('disk failed'));
    await expect(store.dispose('s-1')).rejects.toThrow('disk failed');
    append.mockRestore();
    expect((store as any).references.has('s-1')).toBe(false);
    expect((store as any).failed.has('s-1')).toBe(false);
    // The destroyed session's unsaved part must not linger and break quit-time flushAll.
    expect((store as any).open.has('s-1')).toBe(false);
    await expect(store.flushAll()).resolves.toBeUndefined();
  });

  it('dispose flushes the in-flight part and clears the open buffer', async () => {
    await store.create(HEADER);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'partial', partId: 'p1' }, 'a1') as any);
    await store.dispose('s-1'); // graceful mid-stream teardown — must persist the part
    expect((store as any).references.has('s-1')).toBe(false);
    // The part is now on disk...
    expect(store.readEvents('s-1', HEADER.cwd)).toMatchObject([{ type: 'assistant-text', data: { text: 'partial' } }]);
    // ...and the open map no longer holds it: a follow-up delta with the SAME
    // partId opens a FRESH part instead of concatenating onto the disposed one.
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'second', partId: 'p1' }, 'a2') as any);
    await store.append(HEADER.cwd, ev('turn-complete', {}, 't1') as any);
    const texts = store.readEvents('s-1', HEADER.cwd).filter((e: any) => e.type === 'assistant-text').map((e: any) => e.data.text);
    expect(texts).toEqual(['partial', 'second']); // two separate parts, not 'partialsecond'
  });

  it('flushAll flushes open parts across multiple sessions', async () => {
    const HEADER2: NativeSessionHeader = { ...HEADER, sessionId: 's-2' };
    const ev2 = (type: string, data: any, uuid: string) => ({ type, sessionId: 's-2', uuid, timestamp: 1720600001000, data });
    await store.create(HEADER);
    await store.create(HEADER2);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'one', partId: 'p1' }, 'a1') as any);
    await store.append(HEADER2.cwd, ev2('assistant-text', { text: 'two', partId: 'p1' }, 'b1') as any);
    await store.flushAll();
    expect(store.readEvents('s-1', HEADER.cwd)).toMatchObject([{ data: { text: 'one' } }]);
    expect(store.readEvents('s-2', HEADER2.cwd)).toMatchObject([{ data: { text: 'two' } }]);
  });

  it('preserves ordering across multiple turns', async () => {
    await store.create(HEADER);
    // Turn 1
    await store.append(HEADER.cwd, ev('user-message', { text: 'q1' }, 'u1') as any);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'a1', partId: 'p1' }, 'a1') as any);
    await store.append(HEADER.cwd, ev('turn-complete', {}, 't1') as any);
    // Turn 2
    await store.append(HEADER.cwd, ev('user-message', { text: 'q2' }, 'u2') as any);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'a2', partId: 'p2' }, 'a2') as any);
    await store.append(HEADER.cwd, ev('turn-complete', {}, 't2') as any);
    const types = store.readEvents('s-1', HEADER.cwd).map((e: any) => e.type);
    expect(types).toEqual(['user-message', 'assistant-text', 'turn-complete', 'user-message', 'assistant-text', 'turn-complete']);
  });

  it('coalesces interleaved reasoning/text parts within one turn, in order', async () => {
    await store.create(HEADER);
    await store.append(HEADER.cwd, ev('assistant-thinking', { text: 'think-a', partId: 'r1' }, 'r1a') as any);
    await store.append(HEADER.cwd, ev('assistant-thinking', { text: '-b', partId: 'r1' }, 'r1b') as any);
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'answer', partId: 'p1' }, 'a1') as any);
    await store.append(HEADER.cwd, ev('assistant-thinking', { text: 'more-think', partId: 'r2' }, 'r2a') as any);
    await store.append(HEADER.cwd, ev('turn-complete', {}, 't1') as any);
    const events = store.readEvents('s-1', HEADER.cwd);
    expect(events.map((e: any) => e.type)).toEqual(['assistant-thinking', 'assistant-text', 'assistant-thinking', 'turn-complete']);
    expect((events[0] as any).data).toMatchObject({ text: 'think-a-b', partId: 'r1' });
    expect((events[1] as any).data).toMatchObject({ text: 'answer', partId: 'p1' });
    expect((events[2] as any).data).toMatchObject({ text: 'more-think', partId: 'r2' });
  });

  // tool-use / tool-result persist VERBATIM, including the structuredPatch hunks the diff view renders: a
  // resume rebuild reads them back.
  it('round-trips a tool-use/tool-result pair through append→readEvents unchanged (incl. structuredPatch)', async () => {
    await store.create(HEADER);
    const useEvent = ev('tool-use', {
      toolUseId: 'call-1', toolName: 'Edit', toolInput: { file_path: 'a.ts', old_string: 'x', new_string: 'y' },
    }, 'tu1') as any;
    const structuredPatch = [
      { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [' ctx', '-x', '+y'] },
    ];
    const resultEvent = ev('tool-result', {
      toolUseId: 'call-1', toolName: 'Edit', toolResult: 'Edited a.ts', isError: false, structuredPatch,
    }, 'tr1') as any;
    await store.append(HEADER.cwd, useEvent);
    await store.append(HEADER.cwd, resultEvent);
    const events = store.readEvents('s-1', HEADER.cwd);
    // Deep-equal both events verbatim — nothing coalesced, nothing dropped, and
    // the nested structuredPatch survives the JSON round-trip intact.
    expect(events).toEqual([useEvent, resultEvent]);
    expect((events[1] as any).data.structuredPatch).toEqual(structuredPatch);
  });

  // The buffered open part must be a CLONE of the caller's event.
  it('buffered deltas are clones — caller mutation after append does not leak into the file', async () => {
    await store.create(HEADER);
    const delta = ev('assistant-text', { text: 'Hel', partId: 'p1' }, 'a1') as any;
    await store.append(HEADER.cwd, delta);
    delta.data.text = 'CORRUPTED';
    delta.data.partId = 'poisoned';
    await store.append(HEADER.cwd, ev('assistant-text', { text: 'lo!', partId: 'p1' }, 'a2') as any);
    await store.append(HEADER.cwd, ev('turn-complete', {}, 't1') as any);
    const events = store.readEvents('s-1', HEADER.cwd);
    expect((events[0] as any).data).toMatchObject({ text: 'Hello!', partId: 'p1' });
  });

  // has() backs the phantom-record gate (is this id native before a flag or note seeds a record?), so it
  // must find PERSISTED sessions, not only live ones.
  describe('has', () => {
    it('finds a persisted session regardless of which project it lives under', async () => {
      await store.create(HEADER);
      expect(store.has('s-1')).toBe(true);
    });

    it('is false for an unknown id, and does not require the session to be live', async () => {
      await store.create(HEADER);
      expect(store.has('never-existed')).toBe(false);
      // Nothing here is "live" — the store has no concept of liveness — so a
      // true answer above proves the check is disk-backed, not registry-backed.
    });

    it('is false when no sessions directory exists at all', () => {
      expect(store.has('s-1')).toBe(false); // no create() call in this test
    });
  });

  describe('specialist child headers', () => {
    const CHILD: NativeSessionHeader = {
      ...HEADER, sessionId: 'child-1',
      parentSessionId: 'root-1', sessionKind: 'specialist', agentType: 'explorer',
    };
    it('round-trips the additive child fields through create() and readHeader', async () => {
      await store.create(CHILD);
      const back = store.readHeader('child-1', HEADER.cwd);
      expect(back?.parentSessionId).toBe('root-1');
      expect(back?.agentType).toBe('explorer');
    });
    it('list() hides specialist children by default and includes them on request', async () => {
      await store.create({ ...HEADER, sessionId: 'root-1' });
      await store.create(CHILD);
      const defaults = await store.listAsync();
      expect(defaults.map(e => e.sessionId)).toEqual(['root-1']);
      const all = await store.listAsync({ includeChildren: true });
      expect(all.map(e => e.sessionId).sort()).toEqual(['child-1', 'root-1']);
    });
    it('a v1 header WITHOUT the new fields still validates (no migration)', async () => {
      await store.create({ ...HEADER, sessionId: 'old-1' });   // exactly the pre-plan-1a field set
      const back = store.readHeader('old-1', HEADER.cwd);
      expect(back?.sessionId).toBe('old-1');
      expect(back?.parentSessionId).toBeUndefined();
      expect(back?.sessionKind).toBeUndefined();
    });
  });
});

// Native sessions use the FROZEN nativeStoreSlug; the CC mirror also uppercases a Windows drive letter.
// Unifying them would orphan existing native transcripts (slug-encoding.ts).
describe('native/CC slug divergence — FREEZE PIN, do not delete', () => {
  it('native uses the frozen rule; the CC mirror drive-normalizes', async () => {
    const { nativeStoreSlug, ccProjectSlug } = await import('../src/main/slug-encoding');
    expect(nativeStoreSlug('c:\\Users\\d\\proj')).toBe('c--Users-d-proj');
    expect(ccProjectSlug('c:\\Users\\d\\proj')).toBe('C--Users-d-proj');   // NOT equal — pinned
  });
});
