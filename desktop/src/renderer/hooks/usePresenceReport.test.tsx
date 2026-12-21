// @vitest-environment jsdom
// What a screen tells the computer about who is looking at what.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { renderHook, act } from '@testing-library/react';
import { usePresenceReport, PRESENCE_PING_MS } from './usePresenceReport';
import { REMOTE_RECONNECTED_EVENT } from '../remote-events';

let sent: any[] = [];
let visibility: 'visible' | 'hidden' = 'visible';
const show = (v: 'visible' | 'hidden') => { visibility = v; document.dispatchEvent(new Event('visibilitychange')); };
const move = (x: number) => { const e = new Event('pointermove'); Object.assign(e, { screenX: x, screenY: 1 }); window.dispatchEvent(e); };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  sent = []; visibility = 'visible';
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  (window as any).claude = { attention: { presence: (p: any) => sent.push(p) } };
});
afterEach(() => { vi.useRealTimers(); delete (window as any).claude; delete (document as any).visibilityState; });

describe('usePresenceReport', () => {
  it('says hello on opening without claiming anybody is there, and names the new conversation when it changes', () => {
    const { rerender } = renderHook(({ id }) => usePresenceReport(id), { initialProps: { id: 'a' as string | null } });
    expect(sent).toEqual([{ sessionId: 'a', front: true, input: false, hello: true }]);
    rerender({ id: null }); // a full-screen page covers the chat
    expect(sent[1]).toEqual({ sessionId: null, front: true, input: false });
  });

  it('reports use at most every ten seconds', () => {
    renderHook(() => usePresenceReport('a'));
    sent = [];
    for (let i = 0; i < 50; i++) window.dispatchEvent(new Event('keydown'));
    expect(sent).toHaveLength(1);
    sent = [];
    vi.setSystemTime(Date.now() + PRESENCE_PING_MS);
    for (let i = 0; i < 50; i++) window.dispatchEvent(new Event('keydown'));
    expect(sent).toEqual([{ sessionId: 'a', front: true, input: true }]);
  });

  it('the page scrolling itself, or shifting under a still mouse, is nobody', () => {
    renderHook(() => usePresenceReport('a'));
    sent = [];
    move(5);
    vi.setSystemTime(Date.now() + PRESENCE_PING_MS);
    window.dispatchEvent(new Event('scroll'));
    move(5);
    expect(sent).toHaveLength(0);
    move(6);
    expect(sent).toHaveLength(1);
  });

  it('a hidden page listens to nothing, and coming back says hello', () => {
    renderHook(() => usePresenceReport('a'));
    sent = [];
    act(() => show('hidden'));
    expect(sent).toEqual([{ sessionId: 'a', front: false, input: false }]);
    vi.setSystemTime(Date.now() + PRESENCE_PING_MS);
    window.dispatchEvent(new Event('keydown'));
    expect(sent).toHaveLength(1);
    act(() => show('visible'));
    expect(sent[1]).toEqual({ sessionId: 'a', front: true, input: true, hello: true });
  });

  it('says everything again after a phone gets its line back, claiming somebody only if it was just touched', () => {
    renderHook(() => usePresenceReport('a'));
    sent = [];
    act(() => { window.dispatchEvent(new Event(REMOTE_RECONNECTED_EVENT)); });
    expect(sent).toEqual([{ sessionId: 'a', front: true, input: false, hello: true }]);
    window.dispatchEvent(new Event('keydown'));
    act(() => { window.dispatchEvent(new Event(REMOTE_RECONNECTED_EVENT)); });
    expect(sent[2]).toEqual({ sessionId: 'a', front: true, input: true, hello: true });
  });
});
