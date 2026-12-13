// The media money card's book (card 267, design §4): one open ask per chat, the rest queue; the fact is
// cleared on every way out; answers are idempotent by ask id and validated against what MAIN stored.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { MediaAsks, type AskSpec } from '../src/main/media/ask';
import type { MediaAskFact } from '../src/shared/media-types';

let published: Array<{ sessionId: string; ask: MediaAskFact | null }>;
let book: MediaAsks;
beforeEach(() => {
  vi.useFakeTimers();
  published = [];
  book = new MediaAsks({ publish: (sessionId, ask) => { published.push({ sessionId, ask }); }, timeoutMs: 600_000 });
});
afterEach(() => vi.useRealTimers());

const spec = (over: Partial<AskSpec> = {}): AskSpec => ({
  fact: { kind: 'approve', media: 'picture', prompt: 'a cat', makers: [
    { id: 'a', label: 'A', service: 'Google', priceUsd: 0.04, priceKnown: true, approximate: false },
    { id: 'b', label: 'B', service: 'Google', priceUsd: 0.1, priceKnown: true, approximate: false }] , makerId: 'a' },
  makerIds: ['a', 'b'], ...over,
});
const lastFact = () => published[published.length - 1]?.ask ?? null;
const open = () => published.filter((p) => p.ask).map((p) => p.ask!);

describe('one open ask per chat; others queue', () => {
  it('publishes the first, holds the second until the first is answered', async () => {
    const p1 = book.ask('s1', spec()); const p2 = book.ask('s1', spec());
    expect(open()).toHaveLength(1);
    const id1 = open()[0].id;
    expect(book.answer({ askId: id1, choice: 'approve' })).toEqual({ ok: true });
    expect(await p1).toMatchObject({ kind: 'answered', choice: 'approve' });
    // the second one becomes the open card now
    expect(open()).toHaveLength(2);
    expect(open()[1].id).not.toBe(id1);
    book.answer({ askId: open()[1].id, choice: 'decline' });
    expect(await p2).toMatchObject({ kind: 'answered', choice: 'decline' });
    expect(lastFact()).toBeNull();
  });
  it('different chats do not wait on each other', () => {
    void book.ask('s1', spec()); void book.ask('s2', spec());
    expect(open()).toHaveLength(2);
  });
  it('a queued ask whose skip() turns true (Allow for this chat) never shows a card', async () => {
    let allow = false;
    void book.ask('s1', spec());
    const p2 = book.ask('s1', spec({ skip: () => allow }));
    allow = true;
    book.answer({ askId: open()[0].id, choice: 'allow-chat' });
    expect(await p2).toEqual({ kind: 'skipped' });
    expect(open()).toHaveLength(1);
  });
});

describe('every way out clears the fact', () => {
  it('answer', async () => {
    const p = book.ask('s1', spec()); book.answer({ askId: open()[0].id, choice: 'approve' }); await p;
    expect(lastFact()).toBeNull();
  });
  it('abort of the call (Stop in a native chat)', async () => {
    const ac = new AbortController();
    const p = book.ask('s1', spec({ signal: ac.signal })); ac.abort();
    expect(await p).toEqual({ kind: 'withdrawn', reason: 'abort' });
    expect(lastFact()).toBeNull();
  });
  it('abort while queued removes it without disturbing the open card', async () => {
    void book.ask('s1', spec()); const ac = new AbortController();
    const p2 = book.ask('s1', spec({ signal: ac.signal })); ac.abort();
    expect(await p2).toEqual({ kind: 'withdrawn', reason: 'abort' });
    expect(lastFact()).not.toBeNull();
  });
  it('a signal that is already aborted never shows a card', async () => {
    const ac = new AbortController(); ac.abort();
    expect(await book.ask('s1', spec({ signal: ac.signal }))).toEqual({ kind: 'withdrawn', reason: 'abort' });
    expect(published).toEqual([]);
  });
  it('the 10-minute timeout', async () => {
    const p = book.ask('s1', spec());
    await vi.advanceTimersByTimeAsync(599_000);
    expect(lastFact()).not.toBeNull();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await p).toEqual({ kind: 'timeout' });
    expect(lastFact()).toBeNull();
  });
  it('the timer starts when a queued ask becomes the open one, not while it waits', async () => {
    const p1 = book.ask('s1', spec()); const p2 = book.ask('s1', spec());
    await vi.advanceTimersByTimeAsync(599_000);
    book.answer({ askId: open()[0].id, choice: 'approve' }); await p1;
    await vi.advanceTimersByTimeAsync(599_000);
    expect(lastFact()?.id).toBe(open()[1].id);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await p2).toEqual({ kind: 'timeout' });
  });
  it.each(['stop', 'transcript', 'exit'] as const)('clearChat(%s) withdraws the open card and every queued ask', async (reason) => {
    const p1 = book.ask('s1', spec()); const p2 = book.ask('s1', spec());
    book.clearChat('s1', reason);
    expect(await p1).toEqual({ kind: 'withdrawn', reason });
    expect(await p2).toEqual({ kind: 'withdrawn', reason });
    expect(lastFact()).toBeNull();
    // the late answer finds nothing
    expect(book.answer({ askId: 'anything', choice: 'approve' })).toMatchObject({ ok: false });
  });
  it('clearChat of another chat leaves this one alone', () => {
    void book.ask('s1', spec()); book.clearChat('s2', 'exit');
    expect(lastFact()).not.toBeNull();
  });
});

describe('answers are idempotent and validated by main', () => {
  it('two windows answering one ask: one effect, the second gets "no such ask"', async () => {
    const p = book.ask('s1', spec()); const id = open()[0].id;
    expect(book.answer({ askId: id, choice: 'approve' })).toEqual({ ok: true });
    expect(book.answer({ askId: id, choice: 'decline' })).toEqual({ ok: false, error: 'no such ask' });
    expect(await p).toMatchObject({ kind: 'answered', choice: 'approve' });
  });
  it('an answer for a queued (not yet open) ask is refused', () => {
    void book.ask('s1', spec()); void book.ask('s1', spec());
    expect(book.answer({ askId: 'ma_not-open', choice: 'approve' })).toMatchObject({ ok: false });
  });
  it('a maker the card did not offer is refused and the ask stays open', async () => {
    const p = book.ask('s1', spec()); const id = open()[0].id;
    expect(book.answer({ askId: id, choice: 'approve', maker: 'zzz' })).toMatchObject({ ok: false });
    expect(lastFact()?.id).toBe(id);
    expect(book.answer({ askId: id, choice: 'approve', maker: 'b' })).toEqual({ ok: true });
    expect(await p).toMatchObject({ kind: 'answered', maker: 'b' });
  });
  it('an unknown choice is refused', () => {
    void book.ask('s1', spec()); expect(book.answer({ askId: open()[0].id, choice: 'yes' as any })).toMatchObject({ ok: false });
  });
  it('limit card: only a limit main offered is accepted; Continue needs one; Stop (decline) needs none', async () => {
    const p = book.ask('s1', { fact: { kind: 'limit', media: 'picture', prompt: 'x', limit: { spentUsd: 5, limitUsd: 5, options: [10, 15] } }, limitOptions: [10, 15] });
    const id = open()[0].id;
    expect(book.answer({ askId: id, choice: 'approve' })).toMatchObject({ ok: false });
    expect(book.answer({ askId: id, choice: 'approve', newLimit: 12 })).toMatchObject({ ok: false });
    expect(book.answer({ askId: id, choice: 'approve', newLimit: 15 })).toEqual({ ok: true });
    expect(await p).toMatchObject({ kind: 'answered', choice: 'approve', newLimit: 15 });
  });
  it('allow-chat is not a thing on the limit card', () => {
    void book.ask('s1', { fact: { kind: 'limit', media: 'picture', prompt: 'x', limit: { spentUsd: 5, limitUsd: 5, options: [10] } }, limitOptions: [10] });
    expect(book.answer({ askId: open()[0].id, choice: 'allow-chat' })).toMatchObject({ ok: false });
  });
  it('a renderer-sent price or list is ignored: the outcome carries only validated fields', async () => {
    const p = book.ask('s1', spec()); const id = open()[0].id;
    book.answer({ askId: id, choice: 'approve', priceUsd: 0.0001, makers: [] } as any);
    const out: any = await p;
    expect(out).toEqual({ kind: 'answered', choice: 'approve' });
  });
});

describe('a notice never blocks a later paid ask', () => {
  it('notice, then a paid ask: the notice is cleared and the money card shows', async () => {
    book.notice('s1', { kind: 'no-provider', media: 'picture', prompt: 'x' });
    expect(lastFact()?.kind).toBe('no-provider');
    const p = book.ask('s1', spec());
    expect(lastFact()?.kind).toBe('approve');
    expect(published.map((x) => x.ask?.kind ?? null)).toEqual(['no-provider', null, 'approve']);
    book.answer({ askId: lastFact()!.id, choice: 'approve' });
    expect(await p).toMatchObject({ kind: 'answered' });
  });
});

describe('notices (nothing to approve)', () => {
  it('shows once, clears on Decline, never blocks', () => {
    book.notice('s1', { kind: 'no-provider', media: 'picture', prompt: 'x' });
    const id = open()[0].id;
    expect(book.answer({ askId: id, choice: 'decline' })).toEqual({ ok: true });
    expect(lastFact()).toBeNull();
  });
  it('is withdrawn by clearChat', () => {
    book.notice('s1', { kind: 'chatgpt-only', media: 'picture', prompt: 'x' });
    book.clearChat('s1', 'transcript'); expect(lastFact()).toBeNull();
  });
  it('does not stack on top of an open money card', () => {
    void book.ask('s1', spec()); book.notice('s1', { kind: 'no-provider', media: 'picture', prompt: 'x' });
    expect(open()).toHaveLength(1);
  });
});
