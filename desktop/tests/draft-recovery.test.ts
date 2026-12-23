// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearRecoveryDraft, flushRecoveryDrafts, readRecoveryDraft, storedAt, writeRecoveryDraft } from '../src/renderer/state/draft-recovery';
import { bringBackDrafts, moveStoredDraft, noteDraftConversation, writeComposerDraft } from '../src/renderer/components/composer-draft-recovery';

// This test setup's jsdom has no working localStorage; a Map-backed one stands in.
const disk = new Map<string, string>();
Object.defineProperty(window, 'localStorage', { configurable: true, value: {
  getItem: (k: string) => disk.get(k) ?? null, setItem: (k: string, v: string) => { disk.set(k, String(v)); },
  removeItem: (k: string) => { disk.delete(k); }, clear: () => disk.clear(),
  key: (i: number) => [...disk.keys()][i] ?? null, get length() { return disk.size; },
} });

beforeEach(() => { sessionStorage.clear(); window.localStorage.clear(); vi.useFakeTimers(); });
afterEach(() => { flushRecoveryDrafts(); sessionStorage.clear(); window.localStorage.clear(); vi.useRealTimers(); });

describe('draft recovery', () => {
  it('brings unsent words back when their conversation is resumed under a new chat id', () => {
    noteDraftConversation('old-chat', 'conv-1');
    writeComposerDraft('composer:old-chat', { text: 'half a letter', attachments: ['/a.png'] });
    writeComposerDraft('composer:other-chat', { text: 'someone else', attachments: [] });
    flushRecoveryDrafts();
    bringBackDrafts('conv-1', 'new-chat', moveStoredDraft); // Resume after a quit
    flushRecoveryDrafts();
    expect(readRecoveryDraft('composer:new-chat')).toMatchObject({ text: 'half a letter', attachments: ['/a.png'] });
    expect(readRecoveryDraft('composer:old-chat')).toBeNull();
    expect(readRecoveryDraft('composer:other-chat')?.text).toBe('someone else');
  });

  it('learns the conversation after the words were typed, and keeps it across a window reload', async () => {
    writeComposerDraft('composer:early', { text: 'typed first', attachments: [] });
    noteDraftConversation('early', 'conv-2');
    flushRecoveryDrafts();
    vi.resetModules(); // a reload forgets which chat is which conversation
    const fresh = await import('../src/renderer/components/composer-draft-recovery');
    const store = await import('../src/renderer/state/draft-recovery');
    fresh.writeComposerDraft('composer:early', { text: 'typed first, then more', attachments: [] });
    store.flushRecoveryDrafts();
    const move = vi.fn();
    fresh.bringBackDrafts('conv-2', 'next', move);
    expect(move.mock.calls).toEqual([['early', 'next']]);
  });

  it('keeps unsent words and unsaved file edits on disk, so closing the app loses neither', () => {
    writeRecoveryDraft('composer:s9', { text: 'half a letter' });
    writeRecoveryDraft('file:notes', { text: 'edit', mtimeMs: 1 });
    flushRecoveryDrafts();
    sessionStorage.clear(); // what closing the app does
    expect(readRecoveryDraft('composer:s9')).toEqual({ text: 'half a letter' });
    expect(readRecoveryDraft('file:notes')).toEqual({ text: 'edit', mtimeMs: 1 });
    clearRecoveryDraft('composer:s9');
    clearRecoveryDraft('file:notes');
    expect(readRecoveryDraft('composer:s9')).toBeNull();
    expect(readRecoveryDraft('file:notes')).toBeNull();
  });

  it('never lets a big file edit push an unsent message off the disk', () => {
    writeRecoveryDraft('composer:s1', { text: 'm'.repeat(900_000) });
    flushRecoveryDrafts();
    vi.advanceTimersByTime(1000);
    writeRecoveryDraft('file:big', { text: 'f'.repeat(1_400_000), mtimeMs: 1 });
    flushRecoveryDrafts();
    expect(readRecoveryDraft('composer:s1')?.text.length).toBe(900_000);
    expect(readRecoveryDraft('file:big')?.text.length).toBe(1_400_000);
  });

  it('keeps a file too large for the disk with the window, and drops the older disk copy', () => {
    writeRecoveryDraft('file:huge', { text: 'small', mtimeMs: 1 });
    flushRecoveryDrafts();
    writeRecoveryDraft('file:huge', { text: 'h'.repeat(1_800_000), mtimeMs: 1 });
    flushRecoveryDrafts();
    expect(readRecoveryDraft('file:huge')?.text.length).toBe(1_800_000);
    sessionStorage.clear();
    expect(readRecoveryDraft('file:huge')).toBeNull(); // not the stale 'small'
  });

  it('keeps text, attachment paths and original file token through a page reload', () => {
    const draft = { text: 'not sent', attachments: ['/project/a.png'], mtimeMs: 42 };
    writeRecoveryDraft('composer:s1', draft);
    flushRecoveryDrafts();
    expect(readRecoveryDraft('composer:s1')).toEqual(draft);
    expect(window.localStorage.length).toBeGreaterThan(0);
  });

  it('preserves an empty file edit rather than treating it as an empty composer', () => {
    writeRecoveryDraft('file:cleared-text', { text: '', mtimeMs: 42 });
    flushRecoveryDrafts();
    expect(readRecoveryDraft('file:cleared-text')).toEqual({ text: '', mtimeMs: 42 });
  });

  it('clearing a submitted draft cancels its pending write', async () => {
    writeRecoveryDraft('composer:s1', { text: 'already sent' });
    clearRecoveryDraft('composer:s1');
    await vi.advanceTimersByTimeAsync(500);
    expect(readRecoveryDraft('composer:s1')).toBeNull();
  });

  it('expires abandoned drafts without changing other browser state', () => {
    sessionStorage.setItem('unrelated', 'keep');
    writeRecoveryDraft('file:one', { text: 'old edit', mtimeMs: 42 });
    flushRecoveryDrafts();
    vi.advanceTimersByTime(8 * 24 * 60 * 60 * 1000);
    expect(readRecoveryDraft('file:one')).toBeNull();
    expect(sessionStorage.getItem('unrelated')).toBe('keep');
  });
});

// The disk copy of a file edit is for the NEXT run of the app. Within one run every window keeps its own.
describe('file edits on disk and more than one window', () => {
  const run = (at: number) => { (window as { ycRunStartedAt?: number }).ycRunStartedAt = at; };
  afterEach(() => { delete (window as { ycRunStartedAt?: number }).ycRunStartedAt; });
  const anotherWindow = () => sessionStorage.clear();
  const type = (text: string) => { writeRecoveryDraft('file:x', { text, mtimeMs: 1 }); flushRecoveryDrafts(); };

  it('does not hand one window the typing of another that is still open', () => {
    run(Date.now());
    type('A is typing');
    anotherWindow();
    expect(readRecoveryDraft('file:x')).toBeNull();
    clearRecoveryDraft('file:x'); // B cancels its own edit: A's copy for the next run stays
    run(Date.now() + 60_000);
    expect(readRecoveryDraft('file:x')?.text).toBe('A is typing');
  });

  it('offers it after a restart, until it is saved or discarded', () => {
    run(Date.now());
    type('left over');
    anotherWindow();
    vi.advanceTimersByTime(1000);
    run(Date.now());
    expect(readRecoveryDraft('file:x')?.text).toBe('left over');
    clearRecoveryDraft('file:x');
    expect(readRecoveryDraft('file:x')).toBeNull();
  });

  it('does not bring back a file edit the window had to make room by dropping', () => {
    type('small edit');
    writeRecoveryDraft('file:big', { text: 'b'.repeat(2_200_000) });
    flushRecoveryDrafts();
    anotherWindow();
    expect(readRecoveryDraft('file:x')).toBeNull();
  });

  it('never leaves an older copy to come back when the newest one cannot be kept', () => {
    type('older');
    type('n'.repeat(2_300_000));
    anotherWindow();
    vi.resetModules();
    expect(window.localStorage.length).toBe(0);
  });
});

describe('flush does not re-parse the other stored drafts', () => {
  it('reads each other draft\'s age without JSON.parse of its text, and evicts the same way', () => {
    // Three big stored drafts from "other" sessions.
    for (const k of ['a', 'b', 'c']) {
      writeRecoveryDraft(`composer:${k}`, { text: k.repeat(200_000) });
      flushRecoveryDrafts();
      vi.advanceTimersByTime(1000);
    }
    const parse = vi.spyOn(JSON, 'parse');
    writeRecoveryDraft('composer:new', { text: 'typing' });
    flushRecoveryDrafts();
    // No parse may be handed a megabyte-class string (the old flush parsed all three).
    const big = parse.mock.calls.filter(([s]) => typeof s === 'string' && s.length > 100_000);
    parse.mockRestore();
    expect(big).toHaveLength(0);
    expect(readRecoveryDraft('composer:a')?.text.length).toBe(200_000);
  });

  it('storedAt agrees with JSON.parse on our records and falls back on anything else', () => {
    const ours = JSON.stringify({ v: 1, at: 1234567890123, draft: { text: 'x', attachments: [] } });
    expect(storedAt(ours)).toBe(JSON.parse(ours).at);
    expect(storedAt('{"at":5,"v":1}')).toBe(5); // other key order: full parse
    expect(storedAt('{"v":1}')).toBe(0);        // no stamp
    expect(storedAt('{"v":1,"at":99,"draft":')).toBe(0); // truncated: malformed sorts first
    expect(storedAt('not json')).toBe(0);
    expect(storedAt('')).toBe(0);
  });

  it('a draft that could not be saved stays readable, not the older copy left in storage', () => {
    writeRecoveryDraft('composer:full', { text: 'older' });
    flushRecoveryDrafts();
    const set = vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => { throw new Error('quota'); });
    writeRecoveryDraft('composer:full', { text: 'newer' });
    flushRecoveryDrafts();
    expect(readRecoveryDraft('composer:full')?.text).toBe('newer');
    set.mockRestore();
    clearRecoveryDraft('composer:full');
    expect(readRecoveryDraft('composer:full')).toBeNull();
  });
});
