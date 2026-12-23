// Searching "lease" returned every chat that said "please". A word is matched from where a word starts, whole
// words first.
import { describe, it, expect } from 'vitest';
import { findWord } from '../src/shared/word-match';
import { createContentMatcher } from '../src/main/chatsearch-index/search-core';
import { splitSearchResults } from '../src/renderer/components/resume-browser-filters';

describe('findWord', () => {
  it('does not find a word inside another', () => {
    expect(findWord('can you please help', 'lease')).toBeNull();
    expect(findWord('a release', 'lease')).toBeNull();
  });
  it('finds a word start, preferring the whole word', () => {
    expect(findWord('leases, then the lease', 'lease')).toEqual({ at: 17, whole: true });
    expect(findWord('leasehold', 'lease')).toEqual({ at: 0, whole: false });
  });
  it('counts camelCase, underscores and digits as word edges', () => {
    expect(findWord('useSession hook', 'session')?.at).toBe(3);
    expect(findWord('my_lease.pdf', 'lease')?.whole).toBe(true);
    expect(findWord('report2026', '2026')?.whole).toBe(true);
  });
  // İ grows by one when lower-cased, which shifted every later position.
  it('finds words after a Turkish capital I with a dot', () => {
    expect(findWord('İstanbul tatil planı', 'tatil')).toEqual({ at: 9, whole: true });
    expect(findWord('İstanbul', 'İstanbul'.toLowerCase())).toEqual({ at: 0, whole: true });
    // Mac file names spell it as I followed by a separate dot.
    expect(findWord('I\u0307stanbul', 'İstanbul'.toLowerCase())?.at).toBe(0);
  });
  it('matches anywhere in scripts written without spaces', () => {
    expect(findWord('我的租约在哪里', '租约')?.at).toBe(2);
  });
});

describe('chat search', () => {
  const turn = (c: string, x: string, day: number) => ({ conversationId: c, turn: 1, ts: `2026-01-0${day}T00:00:00.000Z`, text: x });

  it('leaves out "please" and puts whole-word chats first, even when older', () => {
    const m = createContentMatcher('lease')!;
    m.add('claude', turn('please', 'please fix this', 3));
    m.add('claude', turn('leasehold', 'the leasehold terms', 2));
    m.add('claude', turn('lease', 'sign the lease', 1));
    const hits = m.results();
    expect(hits.map((h) => h.id)).toEqual(['lease', 'leasehold']);
    expect(hits.map((h) => !!h.partial)).toEqual([false, true]);

    const rows = hits.map((h, i) => ({ sessionId: h.id, name: 'x', projectSlug: '', projectPath: '', lastModified: i, size: 0 }));
    const { inside } = splitSearchResults(rows, 'desc', 'lease', {}, new Map(hits.map((h) => [h.id, h])));
    expect(inside.map((r) => r.sessionId)).toEqual(['lease', 'leasehold']);
  });
});
