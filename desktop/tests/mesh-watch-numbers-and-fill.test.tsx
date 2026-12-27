// @vitest-environment jsdom
// Three small guarantees for a chat another device runs (Mesh watching):
//  * the status bar shows NONE of this device's context / usage numbers for it (mesh parity audit row 24: they would be the wrong device's);
//  * a newer copy replaces the chat in place with no notice, yet no message this device's person sent can vanish from view (watching deck W-10);
//  * its finishing and its waiting requests reach this device's own attention sounds exactly as a local chat's do (watching task item 6).
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useStatusBarData } from '../src/renderer/hooks/useStatusBarProps';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import type { ChatState } from '../src/renderer/state/chat-types';

const feed = {
  usage: { five_hour: { utilization: 42, resets_at: 'x' } }, chatgptUsage: { five_hour: { utilization: 9, resets_at: 'x' } }, updateStatus: null, announcement: null,
  contextMap: { s1: 61 }, gitBranchMap: { s1: 'main' }, sessionStatsMap: { s1: { costUsd: 1.5 } }, syncWarnings: null,
};

describe('the status bar of a chat another device runs', () => {
  it('a chat this device runs keeps every number (nothing changes for it)', () => {
    const { result } = renderHook(() => useStatusBarData(feed as never, 's1', false));
    expect(result.current).toMatchObject({ usage: feed.usage, contextPercent: 61, gitBranch: 'main', sessionStats: { costUsd: 1.5 } });
  });
  it('a watched chat shows none of this device\'s numbers, whichever plan the chat is on', () => {
    for (const plan of [false, true]) {
      const { result } = renderHook(() => useStatusBarData(feed as never, 's1', plan, false, true));
      expect(result.current).toMatchObject({ usage: null, contextPercent: null, gitBranch: null, sessionStats: null });
    }
  });
});

describe('a newer copy of a watched chat', () => {
  const SID = 's1';
  const fresh = (): ChatState => chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: SID });
  const texts = (s: ChatState): string[] => s.get(SID)!.timeline.filter((e) => e.kind === 'user').map((e) => (e as { message: { content: string } }).message.content);

  it('replaces the chat in place and leaves no notice behind (no "discarded" line, nothing but what the copy holds)', () => {
    let st = fresh();
    st = chatReducer(st, { type: 'TRANSCRIPT_USER_MESSAGE', sessionId: SID, uuid: 'u1', text: 'old question', timestamp: 1 } as never);
    st = chatReducer(st, { type: 'SESSION_FILL_RESET', sessionId: SID });
    expect(st.get(SID)!.timeline).toEqual([]);
  });
  it('a message this device sent that the copy has not echoed is kept, never replaced', () => {
    let st = fresh();
    st = chatReducer(st, { type: 'USER_PROMPT', sessionId: SID, content: 'sent from here', timestamp: 2, sendId: 'a' } as never);
    st = chatReducer(st, { type: 'SESSION_FILL_RESET', sessionId: SID });
    expect(texts(st)).toEqual(['sent from here']);
  });
  it('typed text a drop refused (kept for the person) survives a replacement too', () => {
    let st = fresh();
    st = chatReducer(st, { type: 'UNSENT_RETAINED', sessionId: SID, content: 'refused text', timestamp: 3, sendId: 'b', note: 'not-sent' } as never);
    st = chatReducer(st, { type: 'SESSION_FILL_RESET', sessionId: SID });
    expect(texts(st)).toEqual(['refused text']);
  });
  it('every user message on screen is, after a replacement, either still shown or already confirmed by the copy; the rest are pending ones that stay', () => {
    let st = fresh();
    st = chatReducer(st, { type: 'USER_PROMPT', sessionId: SID, content: 'one', timestamp: 1, sendId: 'a' } as never);
    st = chatReducer(st, { type: 'USER_PROMPT', sessionId: SID, content: 'two', timestamp: 2, sendId: 'b' } as never);
    const before = texts(st);
    st = chatReducer(st, { type: 'SESSION_FILL_RESET', sessionId: SID });
    // the copy's own lines echo 'one' only; 'two' is not in the copy
    st = chatReducer(st, { type: 'TRANSCRIPT_USER_MESSAGE', sessionId: SID, uuid: 'e1', text: 'one', timestamp: 3 } as never);
    expect(texts(st).sort()).toEqual(before.sort());
  });
});

describe('attention for a chat another device runs', () => {
  beforeEach(() => vi.resetModules());
  it('a request waiting in a watched chat sounds the same attention sound a local chat does, once', async () => {
    const played: string[] = [];
    vi.doMock('../src/renderer/utils/sounds', () => ({ playSound: (c: string) => { played.push(c); } }));
    const { useAttentionSound: hook } = await import('../src/renderer/hooks/useAttentionSound');
    const sessions = [{ id: 'local' }, { id: 'watched' }]; // a watched chat is listed among the window's own sessions (RemoteChats.infosFor)
    const { rerender } = renderHook(({ s }) => hook(sessions, s, false, null), { initialProps: { s: new Map([['local', 'green'], ['watched', 'green']]) } });
    rerender({ s: new Map([['local', 'green'], ['watched', 'red']]) });
    expect(played).toEqual(['attention']);
  });
});
