// @vitest-environment jsdom
// The chips' saved values only count once really read.
import { describe, it, expect, afterEach } from 'vitest';
import { renderHook, waitFor, cleanup } from '@testing-library/react';
import { useModelModes } from '../src/renderer/hooks/useModelModes';
import { dispatchSlashCommand } from '../src/renderer/state/slash-command-dispatcher';

afterEach(() => { cleanup(); delete (window as any).claude; });

describe('useModelModes', () => {
  it('is unread, then read with the real values', async () => {
    (window as any).claude = { modes: { get: async () => ({ fast: true, effort: 'high' }) } };
    const { result } = renderHook(() => useModelModes(0));
    expect(result.current.read).toBe(false);
    await waitFor(() => expect(result.current.read).toBe(true));
    expect(result.current).toMatchObject({ fast: true, effort: 'high' });
  });
  it('stays unread when the read fails (including a not-available-here answer)', async () => {
    let calls = 0;
    (window as any).claude = { modes: { get: () => { calls++; return Promise.reject(Object.assign(new Error('remote-unsupported: modes:get'), { code: 'REMOTE_UNSUPPORTED' })); } } };
    const { result } = renderHook(() => useModelModes(0));
    await waitFor(() => expect(calls).toBe(1));
    await Promise.resolve(); await Promise.resolve();
    expect(result.current.read).toBe(false);
  });
  it('stays unread when there is no modes api or a non-object answer', async () => {
    (window as any).claude = {};
    expect(renderHook(() => useModelModes(0)).result.current.read).toBe(false);
    let called = false;
    (window as any).claude = { modes: { get: async () => { called = true; return null; } } };
    const { result } = renderHook(() => useModelModes(0));
    await waitFor(() => expect(called).toBe(true));
    expect(result.current.read).toBe(false);
  });
  it('keeps its last real values if a later re-read fails', async () => {
    let fail = false;
    (window as any).claude = { modes: { get: async () => { if (fail) throw new Error('x'); return { fast: true, effort: 'low' }; } } };
    const { result, rerender } = renderHook(({ k }) => useModelModes(k), { initialProps: { k: 0 } });
    await waitFor(() => expect(result.current.read).toBe(true));
    fail = true; rerender({ k: 1 });
    await Promise.resolve(); await Promise.resolve();
    expect(result.current).toMatchObject({ read: true, fast: true, effort: 'low' });
  });

  const typed = (raw: string) => dispatchSlashCommand({ raw, sessionId: 's', view: 'chat', files: [], dispatch: () => {}, timeline: [], callbacks: {} });

  it('re-reads once a typed /effort or /fast has been saved', async () => {
    const saved = { fast: false, effort: 'auto' };
    (window as any).claude = { modes: { get: async () => ({ ...saved }), set: async (m: object) => Object.assign(saved, m) } };
    const { result } = renderHook(() => useModelModes(0));
    await waitFor(() => expect(result.current.read).toBe(true));
    typed('/effort high');
    await waitFor(() => expect(result.current.effort).toBe('high'));
    typed('/fast on');
    await waitFor(() => expect(result.current.fast).toBe(true));
  });

  it('saves Fast mode only for an explicit on or off', () => {
    const sets: object[] = [];
    (window as any).claude = { modes: { set: async (m: object) => { sets.push(m); return m; } } };
    typed('/fast status');
    typed('/fast off');
    typed('/fast ON');
    expect(sets).toEqual([{ sessionId: 's', fast: false }, { sessionId: 's', fast: true }]);
  });

  it('asks for the OPEN chat\'s values, hides the old chat\'s while the new one is read, and shows nothing for a chat with none recorded', async () => {
    const asked: Array<unknown> = [];
    (window as any).claude = { modes: { get: async (o?: { sessionId?: string }) => { asked.push(o); return o?.sessionId === 'a' ? { fast: true, effort: 'high' } : o?.sessionId === 'b' ? { fast: false, effort: 'low' } : null; } } };
    const { result, rerender } = renderHook(({ s }) => useModelModes(0, s), { initialProps: { s: 'a' } });
    await waitFor(() => expect(result.current).toMatchObject({ read: true, fast: true, effort: 'high' }));
    rerender({ s: 'b' });
    expect(result.current.read).toBe(false);                       // never chat a's values under chat b
    await waitFor(() => expect(result.current).toMatchObject({ read: true, fast: false, effort: 'low' }));
    rerender({ s: 'watched-with-nothing' });
    await waitFor(() => expect(asked.length).toBe(3));
    await Promise.resolve(); await Promise.resolve();
    expect(result.current.read).toBe(false);
    expect(asked).toEqual([{ sessionId: 'a' }, { sessionId: 'b' }, { sessionId: 'watched-with-nothing' }]);
  });
});
