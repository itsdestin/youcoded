// @vitest-environment jsdom
// usePreviewMeta backs the preview header's tag/note sheet: load, optimistic apply, and rollback on a
// refused write. The sheet itself is covered in tests/chat-list-drawer.test.tsx.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, waitFor, act, cleanup } from '@testing-library/react';
import { usePreviewMeta } from './usePreviewMeta';

afterEach(() => { cleanup(); delete (window as any).claude; });

describe('usePreviewMeta', () => {
  it('loads tags and note via session:get-meta for the given id', async () => {
    (window as any).claude = {
      session: { getMeta: vi.fn().mockResolvedValue({ tags: ['tag_a'], note: 'hello', supported: true, flags: {} }) },
    };
    const { result } = renderHook(() => usePreviewMeta('conv-1'));
    expect(result.current.loading).toBe(true);
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.tags).toEqual(['tag_a']);
    expect(result.current.note).toBe('hello');
  });

  it('is a no-op (no IPC call, empty state) when id is null', async () => {
    const getMeta = vi.fn();
    (window as any).claude = { session: { getMeta } };
    const { result } = renderHook(() => usePreviewMeta(null));
    expect(result.current.loading).toBe(false);
    expect(result.current.tags).toEqual([]);
    expect(result.current.note).toBe('');
    expect(getMeta).not.toHaveBeenCalled();
  });

  it('degrades to the empty state instead of throwing when window.claude.session is absent', async () => {
    (window as any).claude = {};
    const { result } = renderHook(() => usePreviewMeta('conv-1'));
    await waitFor(() => expect(result.current.loading).toBe(false));
    expect(result.current.tags).toEqual([]);
    expect(result.current.note).toBe('');
  });

  it('applies a tag optimistically and keeps it applied once setTag confirms — positive control', async () => {
    const setTag = vi.fn().mockResolvedValue({ ok: true });
    (window as any).claude = {
      session: { getMeta: vi.fn().mockResolvedValue({ tags: [], note: '', supported: true, flags: {} }), setTag },
    };
    const { result } = renderHook(() => usePreviewMeta('conv-1'));
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => { await result.current.toggleTag('tag_a', true); });
    expect(result.current.tags).toEqual(['tag_a']);
    expect(setTag).toHaveBeenCalledWith('conv-1', 'tag_a', true);
  });

  it('rolls back an optimistic tag apply when setTag reports {ok:false} — negative case for the test above', async () => {
    const setTag = vi.fn().mockResolvedValue({ ok: false });
    (window as any).claude = {
      session: { getMeta: vi.fn().mockResolvedValue({ tags: [], note: '', supported: true, flags: {} }), setTag },
    };
    const { result } = renderHook(() => usePreviewMeta('conv-1'));
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => { await result.current.toggleTag('tag_a', true); });
    // A refused write must not look like it succeeded.
    expect(result.current.tags).toEqual([]);
  });

  it('rolls back a tag apply when setTag throws', async () => {
    const setTag = vi.fn().mockRejectedValue(new Error('offline'));
    (window as any).claude = {
      session: { getMeta: vi.fn().mockResolvedValue({ tags: [], note: '', supported: true, flags: {} }), setTag },
    };
    const { result } = renderHook(() => usePreviewMeta('conv-1'));
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => { await result.current.toggleTag('tag_a', true); });
    expect(result.current.tags).toEqual([]);
  });

  it('saves a note optimistically and keeps it once setNote confirms — positive control', async () => {
    const setNote = vi.fn().mockResolvedValue({ ok: true });
    (window as any).claude = {
      session: { getMeta: vi.fn().mockResolvedValue({ tags: [], note: 'old', supported: true, flags: {} }), setNote },
    };
    const { result } = renderHook(() => usePreviewMeta('conv-1'));
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => { await result.current.saveNote('new'); });
    expect(result.current.note).toBe('new');
    expect(setNote).toHaveBeenCalledWith('conv-1', 'new');
  });

  it('rolls back a note edit when setNote reports {ok:false}', async () => {
    const setNote = vi.fn().mockResolvedValue({ ok: false });
    (window as any).claude = {
      session: { getMeta: vi.fn().mockResolvedValue({ tags: [], note: 'old', supported: true, flags: {} }), setNote },
    };
    const { result } = renderHook(() => usePreviewMeta('conv-1'));
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => { await result.current.saveNote('new'); });
    expect(result.current.note).toBe('old');
  });

  // Found-chat details, the drawer and the project preview all use this hook: a refused write must say so.
  it('says a refused change was not saved, and keeps a refused note behind Try again', async () => {
    const setNote = vi.fn().mockResolvedValueOnce({ ok: false }).mockResolvedValue({ ok: true });
    (window as any).claude = {
      session: {
        getMeta: vi.fn().mockResolvedValue({ tags: [], note: 'old', supported: true, flags: {} }),
        setNote, setTag: vi.fn().mockResolvedValue({ ok: false }), setFlag: vi.fn().mockRejectedValue(new Error('disk')),
      },
    };
    const notices: any[] = [];
    const hear = (e: Event) => notices.push((e as CustomEvent).detail);
    window.addEventListener('youcoded:notice', hear);
    const { result } = renderHook(() => usePreviewMeta('conv-1'));
    await waitFor(() => expect(result.current.loading).toBe(false));

    await act(async () => { await result.current.toggleTag('tag_a', true); });
    await act(async () => { await result.current.toggleFlag('complete', true); });
    await act(async () => { await result.current.saveNote('call them back'); });
    expect(notices.map((n) => n.message)).toEqual(["Couldn't save this tag change.", "Couldn't save this change.", "Couldn't save the note."]);
    expect(notices[2]).toMatchObject({ untilClosed: true, action: { label: 'Try again' } });
    await act(async () => { notices[2].action.onClick(); });
    await waitFor(() => expect(result.current.note).toBe('call them back'));
    expect(setNote).toHaveBeenLastCalledWith('conv-1', 'call them back');
    window.removeEventListener('youcoded:notice', hear);
  });
});
