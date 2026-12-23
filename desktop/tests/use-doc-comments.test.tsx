// @vitest-environment jsdom
// The `useDocComments` hook against a fake `window.claude.docComments` bridge. Typing only
// updates local state (a debounced add saved truncated text), so tests commit a draft before
// expecting `ipc.add`.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook, waitFor } from '@testing-library/react';
import {
  __resetDocCommentsStoreForTest,
  addComment,
  resolveComment,
  useDocComments,
} from '../src/renderer/state/doc-comments-store';
import { OnScreenContext } from '../src/renderer/state/on-screen-context';

type ListResult = { ok: true; comments: any[] } | { ok: false; error?: string };
type MutationResult = { ok: true; id?: string; reply?: any } | { ok: false; error?: string; field?: string };

function makeFakeIpc() {
  const listeners = new Set<(evt: { path: string; projectRoot?: string }) => void>();
  const ipc = {
    list: vi.fn(async (_path: string, _projectRoot?: string): Promise<ListResult> => ({ ok: true, comments: [] })),
    // The server echoes the caller's id (one test overrides this for the docx/xlsx case where it
    // mints its own).
    add: vi.fn(async (_path: string, _selector: unknown, _text: string, _author: string, _projectRoot?: string, id?: string): Promise<MutationResult> => ({ ok: true, id })),
    reply: vi.fn(async (): Promise<MutationResult> => ({ ok: true })),
    resolve: vi.fn(async (): Promise<MutationResult> => ({ ok: true })),
    reopen: vi.fn(async (): Promise<MutationResult> => ({ ok: true })),
    move: vi.fn(async (): Promise<MutationResult> => ({ ok: true })),
    edit: vi.fn(async (): Promise<MutationResult> => ({ ok: true })),
    editReply: vi.fn(async (): Promise<MutationResult> => ({ ok: true })),
    delete: vi.fn(async (): Promise<MutationResult> => ({ ok: true })),
    deleteReply: vi.fn(async (): Promise<MutationResult> => ({ ok: true })),
    watch: vi.fn(async (): Promise<MutationResult> => ({ ok: true })),
    unwatch: vi.fn(async (): Promise<MutationResult> => ({ ok: true })),
    onChanged: vi.fn((cb: (evt: { path: string; projectRoot?: string }) => void) => {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    }),
  };
  return { ipc, emitChanged: (path: string, projectRoot?: string) => listeners.forEach((cb) => cb({ path, projectRoot })) };
}

function installIpc() {
  const { ipc, emitChanged } = makeFakeIpc();
  (window as any).claude = { docComments: ipc };
  return { ipc, emitChanged };
}

afterEach(() => {
  __resetDocCommentsStoreForTest();
  delete (window as any).claude;
  vi.useRealTimers();
});

describe('useDocComments — list on open, watch while mounted', () => {
  it('calls docComments:list on mount and hydrates from the response', async () => {
    const { ipc } = installIpc();
    ipc.list.mockResolvedValueOnce({
      ok: true,
      comments: [{
        id: 'c-1', path: 'a.md',
        selector: { kind: 'text', selector: { type: 'TextQuoteSelector', exact: 'hello', prefix: '', suffix: '', occurrence: 0 } },
        text: 'note', author: 'user', createdAt: 1, replies: [], resolved: false, history: [],
      }],
    });
    const { result } = renderHook(() => useDocComments('a.md', '/proj'));
    expect(ipc.list).toHaveBeenCalledWith('a.md', '/proj');
    await waitFor(() => expect(result.current.comments).toHaveLength(1));
    expect(result.current.comments[0]).toMatchObject({ id: 'c-1', quote: 'hello', text: 'note' });
  });

  it('subscribes once per path (refcounted) and unwatches only once the last viewer unmounts', async () => {
    const { ipc } = installIpc();
    const first = renderHook(() => useDocComments('shared.md', '/proj'));
    await waitFor(() => expect(ipc.watch).toHaveBeenCalledTimes(1));
    const second = renderHook(() => useDocComments('shared.md', '/proj'));
    // A second viewer on the SAME path does not re-subscribe.
    expect(ipc.watch).toHaveBeenCalledTimes(1);
    first.unmount();
    expect(ipc.unwatch).not.toHaveBeenCalled();
    second.unmount();
    await waitFor(() => expect(ipc.unwatch).toHaveBeenCalledTimes(1));
  });

  it('a docComments:changed push for a path with a live viewer re-lists it', async () => {
    const { ipc, emitChanged } = installIpc();
    const { result } = renderHook(() => useDocComments('watched.md', '/proj'));
    await waitFor(() => expect(ipc.list).toHaveBeenCalledTimes(1));
    ipc.list.mockResolvedValueOnce({
      ok: true,
      comments: [{
        id: 'c-2', path: 'watched.md',
        selector: { kind: 'text', selector: { type: 'TextQuoteSelector', exact: 'new', prefix: '', suffix: '', occurrence: 0 } },
        text: 'from elsewhere', author: 'assistant', createdAt: 2, replies: [], resolved: false, history: [],
      }],
    });
    act(() => emitChanged('watched.md', '/proj'));
    await waitFor(() => expect(ipc.list).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.comments.some((c) => c.id === 'c-2')).toBe(true));
  });

  it('a docComments:changed push for a path nobody has open is ignored', async () => {
    const { ipc, emitChanged } = installIpc();
    renderHook(() => useDocComments('open.md', '/proj'));
    await waitFor(() => expect(ipc.list).toHaveBeenCalledTimes(1));
    act(() => emitChanged('closed.md', '/proj'));
    // No second list() call for a file nothing is watching.
    expect(ipc.list).toHaveBeenCalledTimes(1);
  });

  // Store maps are keyed by (projectRoot, path): same relative name, different projects.
  describe('two projects sharing a relative path never merge (F3)', () => {
    it('keeps each project\'s comments in its own list', async () => {
      const { ipc } = installIpc();
      ipc.list.mockImplementation(async (path: string, projectRoot?: string) => {
        if (path !== 'README.md') return { ok: true, comments: [] };
        if (projectRoot === '/proj-a') {
          return { ok: true, comments: [{ id: 'c-a', path: 'README.md', selector: { kind: 'text', selector: { type: 'TextQuoteSelector', exact: 'a', prefix: '', suffix: '', occurrence: 0 } }, text: 'from A', author: 'user', createdAt: 1, replies: [], resolved: false, history: [] }] };
        }
        return { ok: true, comments: [{ id: 'c-b', path: 'README.md', selector: { kind: 'text', selector: { type: 'TextQuoteSelector', exact: 'b', prefix: '', suffix: '', occurrence: 0 } }, text: 'from B', author: 'user', createdAt: 1, replies: [], resolved: false, history: [] }] };
      });
      const a = renderHook(() => useDocComments('README.md', '/proj-a'));
      const b = renderHook(() => useDocComments('README.md', '/proj-b'));
      await waitFor(() => expect(a.result.current.comments).toHaveLength(1));
      await waitFor(() => expect(b.result.current.comments).toHaveLength(1));
      expect(a.result.current.comments[0].text).toBe('from A');
      expect(b.result.current.comments[0].text).toBe('from B');
    });

    it('a docComments:changed push for one project\'s copy does not re-list the other\'s', async () => {
      const { ipc, emitChanged } = installIpc();
      const a = renderHook(() => useDocComments('README.md', '/proj-a'));
      const b = renderHook(() => useDocComments('README.md', '/proj-b'));
      await waitFor(() => expect(ipc.list).toHaveBeenCalledTimes(2));
      act(() => emitChanged('README.md', '/proj-a'));
      // Only project A's key re-lists — project B, watching the SAME bare
      // path under a DIFFERENT project, must not see a third list() call.
      await waitFor(() => expect(ipc.list).toHaveBeenCalledTimes(3));
      expect(ipc.list).toHaveBeenLastCalledWith('README.md', '/proj-a');
      a.unmount();
      b.unmount();
    });

    it('unwatching one project\'s viewer does not unwatch the other\'s (separate refcounts)', async () => {
      const { ipc } = installIpc();
      const a = renderHook(() => useDocComments('README.md', '/proj-a'));
      const b = renderHook(() => useDocComments('README.md', '/proj-b'));
      await waitFor(() => expect(ipc.watch).toHaveBeenCalledTimes(2));
      a.unmount();
      await waitFor(() => expect(ipc.unwatch).toHaveBeenCalledTimes(1));
      expect(ipc.unwatch).toHaveBeenCalledWith('README.md', '/proj-a');
      // Project B's own subscription is untouched.
      b.unmount();
      await waitFor(() => expect(ipc.unwatch).toHaveBeenCalledTimes(2));
      expect(ipc.unwatch).toHaveBeenCalledWith('README.md', '/proj-b');
    });

    it('adding a comment in one project sends the RIGHT projectRoot and never lands in the other\'s list', async () => {
      const { ipc } = installIpc();
      vi.useFakeTimers();
      const a = renderHook(() => useDocComments('README.md', '/proj-a'));
      const b = renderHook(() => useDocComments('README.md', '/proj-b'));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      let id = '';
      act(() => { id = a.result.current.addComment('quote', 'README.md'); });
      act(() => { a.result.current.setCommentText(id, 'hello from A'); });
      // Only an explicit commit calls docComments:add.
      act(() => { a.result.current.commitDraft(id); });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(ipc.add).toHaveBeenCalledWith('README.md', expect.anything(), 'hello from A', 'user', '/proj-a', id);
      expect(a.result.current.comments.map((c) => c.id)).toContain(id);
      expect(b.result.current.comments.map((c) => c.id)).not.toContain(id);
    });
  });
});

describe('useDocComments — mutations, id minting, refusal + inline error (F4/F7)', () => {
  it('addComment is optimistic and synchronous even with no IPC bridge at all', () => {
    // No window.claude installed — this is exactly what
    // tests/ReadingHighlights.test.tsx already relies on; pinned again here
    // directly against the free function.
    delete (window as any).claude;
    const id = addComment('no-bridge.md', 'quote', 'no-bridge.md');
    expect(id).toBeTruthy();
  });

  // Typing must never persist on a timer: a pause mid-sentence saved a prefix and the rest was
  // lost.
  it('typing never calls docComments:add by itself, however long the pause between keystrokes', async () => {
    vi.useFakeTimers();
    const { ipc } = installIpc();
    const { result } = renderHook(() => useDocComments('draft.md', '/proj'));
    let id = '';
    act(() => { id = result.current.addComment('the quote', 'draft.md'); });
    act(() => { result.current.setCommentText(id, 'h'); });
    // The exact shape of the bug: the OLD 400ms keystroke debounce would
    // have fired here and persisted just 'h'.
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(ipc.add).not.toHaveBeenCalled();
    act(() => { result.current.setCommentText(id, 'he'); });
    act(() => { result.current.setCommentText(id, 'hello'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(ipc.add).not.toHaveBeenCalled();
  });

  it('mints the comment id itself (F4) and committing after a mid-typing pause persists the FULL text, not a truncated prefix', async () => {
    vi.useFakeTimers();
    const { ipc } = installIpc();
    const { result } = renderHook(() => useDocComments('draft.md', '/proj'));
    let id = '';
    act(() => { id = result.current.addComment('the quote', 'draft.md'); });
    expect(id).toMatch(/^c-/);
    expect(result.current.comments.map((c) => c.id)).toEqual([id]);
    act(() => { result.current.setCommentText(id, 'h'); });
    // Pause longer than 400ms after the first character.
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    act(() => { result.current.setCommentText(id, 'he'); });
    act(() => { result.current.setCommentText(id, 'hello'); });
    // Enter / "Comment" / click-away — the one thing that now sends it.
    act(() => { result.current.commitDraft(id); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(ipc.add).toHaveBeenCalledTimes(1);
    expect(ipc.add).toHaveBeenCalledWith('draft.md', expect.objectContaining({ kind: 'text' }), 'hello', 'user', '/proj', id);
    // F4: the renderer's own id IS the persisted id from the start — no swap.
    expect(result.current.comments).toHaveLength(1);
    expect(result.current.comments[0].id).toBe(id);
    expect(result.current.comments[0].text).toBe('hello');
  });

  it('a second commit while the first add is still in flight does not send a second add', async () => {
    vi.useFakeTimers();
    const { ipc } = installIpc();
    let release!: () => void;
    ipc.add.mockImplementationOnce((_p: string, _s: unknown, _t: string, _a: string, _r?: string, id?: string) =>
      new Promise((resolve) => { release = () => resolve({ ok: true, id }); }) as any);
    const { result } = renderHook(() => useDocComments('dbl.md', '/proj'));
    let id = '';
    act(() => { id = result.current.addComment('q', 'dbl.md'); });
    act(() => { result.current.setCommentText(id, 'hello'); });
    act(() => { result.current.commitDraft(id); });
    act(() => { result.current.commitDraft(id); }); // click-away / unmount while add is in flight
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(ipc.add).toHaveBeenCalledTimes(1);
    await act(async () => { release(); await vi.advanceTimersByTimeAsync(0); });
    expect(ipc.add).toHaveBeenCalledTimes(1);
  });

  it('still reconciles onto a DIFFERENT server-minted id (the docx/xlsx safety net)', async () => {
    vi.useFakeTimers();
    const { ipc } = installIpc();
    // A .docx/.xlsx target mints its own id server-side regardless of what
    // the caller sent — this is the one case `res.id !== id` still fires.
    ipc.add.mockResolvedValueOnce({ ok: true, id: 'w-42' });
    const { result } = renderHook(() => useDocComments('brief.docx', '/proj'));
    let id = '';
    act(() => { id = result.current.addComment('the quote', 'brief.docx'); });
    act(() => { result.current.setCommentText(id, 'hello'); });
    act(() => { result.current.commitDraft(id); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.comments).toHaveLength(1);
    expect(result.current.comments[0].id).toBe('w-42');
  });

  it('a docComments:changed refresh that lands its own server copy WHILE add() is still in flight never leaves a duplicate', async () => {
    // The mock's add() emits docComments:changed SYNCHRONOUSLY, so list() can hold the server id
    // before add() resolves: the id swap must not create a duplicate. See persistNewComment.
    vi.useFakeTimers();
    const { ipc, emitChanged } = installIpc();
    const { result } = renderHook(() => useDocComments('race.md', '/proj'));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    let id = '';
    act(() => { id = result.current.addComment('the quote', 'race.md'); });
    act(() => { result.current.setCommentText(id, 'racing'); });

    // `ipc.add` is held open (a manually-resolved promise) so the test can
    // land the `docComments:changed` refresh BEFORE it resolves — the exact
    // ordering that produced the duplicate.
    let resolveAdd!: (v: { ok: true; id: string }) => void;
    ipc.add.mockReturnValueOnce(new Promise((resolve) => { resolveAdd = resolve; }));
    act(() => { result.current.commitDraft(id); }); // Enter / "Comment" / click-away -> ipc.add() (still pending)
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(ipc.add).toHaveBeenCalledTimes(1);

    ipc.list.mockResolvedValueOnce({
      ok: true,
      comments: [{
        id: 'server-won-the-race', path: 'race.md',
        selector: { kind: 'text', selector: { type: 'TextQuoteSelector', exact: 'the quote', prefix: '', suffix: '', occurrence: 0 } },
        text: 'racing', author: 'user', createdAt: 5, replies: [], resolved: false, history: [],
      }],
    });
    // Fake timers are active, so `waitFor`'s own real-timer polling can't
    // make progress here — flush the `list()` promise chain directly instead.
    await act(async () => { emitChanged('race.md', '/proj'); await Promise.resolve(); await Promise.resolve(); });
    expect(result.current.comments.some((c) => c.id === 'server-won-the-race')).toBe(true);

    // NOW let the in-flight add() resolve with the SAME server id.
    await act(async () => { resolveAdd({ ok: true, id: 'server-won-the-race' }); await Promise.resolve(); });
    const ids = result.current.comments.map((c) => c.id);
    expect(ids).toEqual(['server-won-the-race']); // never duplicated
  });

  it('never calls docComments:add while the draft text is still empty', async () => {
    vi.useFakeTimers();
    const { ipc } = installIpc();
    const { result } = renderHook(() => useDocComments('empty-draft.md', '/proj'));
    act(() => { result.current.addComment('quote', 'empty-draft.md'); });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(ipc.add).not.toHaveBeenCalled();
  });

  // Cancel (NewCommentPopover's Esc/Cancel button, or CommentCard's Delete)
  // removes a never-persisted draft with no IPC round trip at all — nothing
  // was ever sent, so there's nothing on the server to undo.
  it('cancelling a draft (removeComment) sends no docComments:add, typed text or not', async () => {
    vi.useFakeTimers();
    const { ipc } = installIpc();
    const { result } = renderHook(() => useDocComments('cancelled.md', '/proj'));
    let id = '';
    act(() => { id = result.current.addComment('the quote', 'cancelled.md'); });
    act(() => { result.current.setCommentText(id, 'never mind'); });
    act(() => { result.current.removeComment(id); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(ipc.add).not.toHaveBeenCalled();
    expect(result.current.comments).toHaveLength(0);
  });

  // A docComments:changed push mid-draft must not alter the draft's text.
  it('a docComments:changed push arriving mid-draft never alters the draft\'s own text', async () => {
    const { ipc, emitChanged } = installIpc();
    const { result } = renderHook(() => useDocComments('mid-draft.md', '/proj'));
    let id = '';
    act(() => { id = result.current.addComment('the quote', 'mid-draft.md'); });
    act(() => { result.current.setCommentText(id, 'still typing this'); });

    ipc.list.mockResolvedValueOnce({
      ok: true,
      comments: [{
        id: 'c-unrelated', path: 'mid-draft.md',
        selector: { kind: 'text', selector: { type: 'TextQuoteSelector', exact: 'other', prefix: '', suffix: '', occurrence: 0 } },
        text: 'someone else\'s comment', author: 'assistant', createdAt: 2, replies: [], resolved: false, history: [],
      }],
    });
    await act(async () => { emitChanged('mid-draft.md', '/proj'); await Promise.resolve(); await Promise.resolve(); });

    // The server has never heard of this draft (it was never committed), so
    // it must survive the refresh untouched, with the unrelated comment
    // merged alongside it.
    const draft = result.current.comments.find((c) => c.id === id);
    expect(draft?.text).toBe('still typing this');
    expect(result.current.comments.map((c) => c.id).sort()).toEqual([id, 'c-unrelated'].sort());
    expect(ipc.add).not.toHaveBeenCalled();
  });

  // A failed add keeps the draft, for Retry, with the error on THAT comment.
  it('a failed add keeps the draft and attaches the error to it, and Retry replays the same call', async () => {
    vi.useFakeTimers();
    const { ipc } = installIpc();
    const { result } = renderHook(() => useDocComments('failed-add.md', '/proj'));
    let id = '';
    act(() => { id = result.current.addComment('the quote', 'failed-add.md'); });
    ipc.add.mockResolvedValueOnce({ ok: false, error: 'lock-timeout' });
    act(() => { result.current.setCommentText(id, 'hello'); });
    act(() => { result.current.commitDraft(id); });
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(ipc.add).toHaveBeenCalledTimes(1);
    // The draft is STILL there (not silently discarded) with its typed text.
    expect(result.current.comments).toHaveLength(1);
    expect(result.current.comments[0].id).toBe(id);
    expect(result.current.comments[0].text).toBe('hello');
    expect(result.current.comments[0].error?.message).toBe('Another change is being saved to this file right now.');

    ipc.add.mockResolvedValueOnce({ ok: true, id });
    // Fake timers are active, so `waitFor`'s own real-timer polling can't
    // make progress here (see the race test above) — flush the promise
    // chain directly instead.
    await act(async () => { result.current.comments[0].error!.onRetry(); await Promise.resolve(); await Promise.resolve(); });
    expect(result.current.comments[0].error).toBeUndefined();
    expect(ipc.add).toHaveBeenCalledTimes(2);
  });

  it('addReply calls docComments:reply with the comment’s own path, and rolls back with an inline error on refusal', async () => {
    const { ipc } = installIpc();
    ipc.list.mockResolvedValueOnce({
      ok: true,
      comments: [{
        id: 'c-1', path: 'thread.md',
        selector: { kind: 'text', selector: { type: 'TextQuoteSelector', exact: 'x', prefix: '', suffix: '', occurrence: 0 } },
        text: 'note', author: 'user', createdAt: 1, replies: [], resolved: false, history: [],
      }],
    });
    const { result } = renderHook(() => useDocComments('thread.md', '/proj'));
    await waitFor(() => expect(result.current.comments).toHaveLength(1));
    ipc.reply.mockResolvedValueOnce({ ok: false, error: 'comment-not-found' });
    act(() => { result.current.addReply('c-1', 'user', 'a reply'); });
    // Optimistic: the reply is visible immediately.
    expect(result.current.comments[0].replies).toHaveLength(1);
    expect(ipc.reply).toHaveBeenCalledWith('thread.md', 'c-1', 'a reply', 'user', '/proj');
    await waitFor(() => expect(result.current.comments[0].replies).toHaveLength(0));
    expect(result.current.comments[0].error?.message).toBe("This comment couldn't be found anymore.");
  });

  // reply needs the same id-swap reconciliation as add.
  describe('addReply reconciles an in-flight optimistic reply against a docComments:changed push', () => {
    function seedOneComment(ipc: ReturnType<typeof makeFakeIpc>['ipc'], path: string) {
      ipc.list.mockResolvedValueOnce({
        ok: true,
        comments: [{
          id: 'c-1', path,
          selector: { kind: 'text', selector: { type: 'TextQuoteSelector', exact: 'x', prefix: '', suffix: '', occurrence: 0 } },
          text: 'note', author: 'user', createdAt: 1, replies: [], resolved: false, history: [],
        }],
      });
    }

    it('swaps the optimistic local reply id for the real persisted one on success (F2)', async () => {
      const { ipc } = installIpc();
      seedOneComment(ipc, 'thread.md');
      const { result } = renderHook(() => useDocComments('thread.md', '/proj'));
      await waitFor(() => expect(result.current.comments).toHaveLength(1));
      let resolveReply!: (v: MutationResult) => void;
      ipc.reply.mockReturnValueOnce(new Promise((resolve) => { resolveReply = resolve; }));
      act(() => { result.current.addReply('c-1', 'user', 'a reply'); });
      const localId = result.current.comments[0].replies[0].id;
      expect(localId).toMatch(/^r-/);
      await act(async () => {
        resolveReply({ ok: true, reply: { id: 'w-3-r1', author: 'user', text: 'a reply', createdAt: 999 } });
        await Promise.resolve();
      });
      expect(result.current.comments[0].replies).toHaveLength(1);
      expect(result.current.comments[0].replies[0].id).toBe('w-3-r1');
    });

    it('a push landing BEFORE the reply\'s own response resolves never duplicates or loses the reply (interleaving)', async () => {
      const { ipc, emitChanged } = installIpc();
      seedOneComment(ipc, 'race.md');
      const { result } = renderHook(() => useDocComments('race.md', '/proj'));
      await waitFor(() => expect(result.current.comments).toHaveLength(1));

      let resolveReply!: (v: MutationResult) => void;
      ipc.reply.mockReturnValueOnce(new Promise((resolve) => { resolveReply = resolve; }));
      act(() => { result.current.addReply('c-1', 'user', 'hello there'); });
      expect(result.current.comments[0].replies).toHaveLength(1); // optimistic

      // The push's own `list()` refresh already reflects the write (the write
      // succeeded; the watcher's push simply arrived first — a genuine race,
      // not a bug, per §7's own framing).
      ipc.list.mockResolvedValueOnce({
        ok: true,
        comments: [{
          id: 'c-1', path: 'race.md',
          selector: { kind: 'text', selector: { type: 'TextQuoteSelector', exact: 'x', prefix: '', suffix: '', occurrence: 0 } },
          text: 'note', author: 'user', createdAt: 1, resolved: false, history: [],
          replies: [{ id: 'w-1-r1', author: 'user', text: 'hello there', createdAt: 500 }],
        }],
      });
      await act(async () => { emitChanged('race.md', '/proj'); await Promise.resolve(); await Promise.resolve(); });
      // Rule 2: the fresh read's own content already reflects this in-flight
      // reply — it is NOT re-appended a second time.
      expect(result.current.comments[0].replies).toHaveLength(1);
      expect(result.current.comments[0].replies[0].id).toBe('w-1-r1');

      // The reply's own response finally resolves — a no-op replace, not a
      // second entry (rule 3's own wording).
      await act(async () => {
        resolveReply({ ok: true, reply: { id: 'w-1-r1', author: 'user', text: 'hello there', createdAt: 500 } });
        await Promise.resolve();
      });
      expect(result.current.comments[0].replies).toHaveLength(1);
      expect(result.current.comments[0].replies[0].id).toBe('w-1-r1');
    });

    it('a push for an UNRELATED change while a reply is still in flight leaves the in-flight one visible, not dropped', async () => {
      const { ipc, emitChanged } = installIpc();
      seedOneComment(ipc, 'busy.md');
      const { result } = renderHook(() => useDocComments('busy.md', '/proj'));
      await waitFor(() => expect(result.current.comments).toHaveLength(1));

      // Held open — this reply never resolves during this test.
      ipc.reply.mockReturnValueOnce(new Promise(() => {}));
      act(() => { result.current.addReply('c-1', 'user', 'still typing this one'); });
      expect(result.current.comments[0].replies).toHaveLength(1);

      // An unrelated change lands — the fresh read has NO knowledge of the
      // in-flight reply (it hasn't settled on disk yet).
      ipc.list.mockResolvedValueOnce({
        ok: true,
        comments: [{
          id: 'c-1', path: 'busy.md',
          selector: { kind: 'text', selector: { type: 'TextQuoteSelector', exact: 'x', prefix: '', suffix: '', occurrence: 0 } },
          text: 'note (edited by someone else)', author: 'user', createdAt: 1, resolved: false, history: [], replies: [],
        }],
      });
      await act(async () => { emitChanged('busy.md', '/proj'); await Promise.resolve(); await Promise.resolve(); });
      // The unrelated change's own fields land...
      expect(result.current.comments[0].text).toBe('note (edited by someone else)');
      // ...but the still-in-flight reply is re-appended, never dropped.
      expect(result.current.comments[0].replies).toHaveLength(1);
      expect(result.current.comments[0].replies[0].text).toBe('still typing this one');
    });

    it('two back-to-back identical replies with a push landing between them each resolve to their OWN correct id (F3 tie-break)', async () => {
      const { ipc, emitChanged } = installIpc();
      seedOneComment(ipc, 'dup.md');
      const { result } = renderHook(() => useDocComments('dup.md', '/proj'));
      await waitFor(() => expect(result.current.comments).toHaveLength(1));

      let resolveFirst!: (v: MutationResult) => void;
      let resolveSecond!: (v: MutationResult) => void;
      ipc.reply.mockReturnValueOnce(new Promise((resolve) => { resolveFirst = resolve; }));
      act(() => { result.current.addReply('c-1', 'user', 'thanks'); });
      const firstLocalId = result.current.comments[0].replies[0].id;

      ipc.reply.mockReturnValueOnce(new Promise((resolve) => { resolveSecond = resolve; }));
      act(() => { result.current.addReply('c-1', 'user', 'thanks'); });
      expect(result.current.comments[0].replies).toHaveLength(2);
      const secondLocalId = result.current.comments[0].replies[1].id;
      expect(secondLocalId).not.toBe(firstLocalId);

      // A push lands with BOTH real replies already settled, ordered by dT —
      // the fresh read's own only signal, since a real reply carries no
      // client-generated correlation token (§7 rule 2's own limitation, F3).
      ipc.list.mockResolvedValueOnce({
        ok: true,
        comments: [{
          id: 'c-1', path: 'dup.md',
          selector: { kind: 'text', selector: { type: 'TextQuoteSelector', exact: 'x', prefix: '', suffix: '', occurrence: 0 } },
          text: 'note', author: 'user', createdAt: 1, resolved: false, history: [],
          replies: [
            { id: 'w-1-r1', author: 'user', text: 'thanks', createdAt: 100 },
            { id: 'w-1-r2', author: 'user', text: 'thanks', createdAt: 200 },
          ],
        }],
      });
      await act(async () => { emitChanged('dup.md', '/proj'); await Promise.resolve(); await Promise.resolve(); });
      // Paired by order (first in-flight <-> earliest dT), never duplicated —
      // exactly two entries, not four.
      expect(result.current.comments[0].replies.map((r: any) => r.id)).toEqual(['w-1-r1', 'w-1-r2']);

      // Each call's OWN response, resolved in ARRIVAL order (not necessarily
      // issue order), still lands on its OWN correct persisted id — never
      // swapped between the two.
      await act(async () => { resolveSecond({ ok: true, reply: { id: 'w-1-r2', author: 'user', text: 'thanks', createdAt: 200 } }); await Promise.resolve(); });
      await act(async () => { resolveFirst({ ok: true, reply: { id: 'w-1-r1', author: 'user', text: 'thanks', createdAt: 100 } }); await Promise.resolve(); });
      expect(result.current.comments[0].replies.map((r: any) => r.id)).toEqual(['w-1-r1', 'w-1-r2']);
    });

    // The same swap must work for an xlsx-shaped (`xt-`) id.
    it('swaps the optimistic local reply id for the real persisted one on success, given an xlsx-shaped id', async () => {
      const { ipc } = installIpc();
      seedOneComment(ipc, 'sheet.xlsx');
      const { result } = renderHook(() => useDocComments('sheet.xlsx', '/proj'));
      await waitFor(() => expect(result.current.comments).toHaveLength(1));
      let resolveReply!: (v: MutationResult) => void;
      ipc.reply.mockReturnValueOnce(new Promise((resolve) => { resolveReply = resolve; }));
      act(() => { result.current.addReply('c-1', 'user', 'a reply'); });
      const localId = result.current.comments[0].replies[0].id;
      expect(localId).toMatch(/^r-/);
      await act(async () => {
        resolveReply({ ok: true, reply: { id: 'xt-1-A1-04C1C54B-2744-A647-93D1-A99C27C7EFDC-r1', author: 'user', text: 'a reply', createdAt: 999 } });
        await Promise.resolve();
      });
      expect(result.current.comments[0].replies).toHaveLength(1);
      expect(result.current.comments[0].replies[0].id).toBe('xt-1-A1-04C1C54B-2744-A647-93D1-A99C27C7EFDC-r1');
    });

    // A reply response with no persisted reply is reconciled by the next push, with no duplicate.
    it('a reply response with no persisted reply attached is still correctly reconciled once the next push lands', async () => {
      const { ipc, emitChanged } = installIpc();
      seedOneComment(ipc, 'unenriched.md');
      const { result } = renderHook(() => useDocComments('unenriched.md', '/proj'));
      await waitFor(() => expect(result.current.comments).toHaveLength(1));

      // The default fake `ipc.reply` (installIpc's own `makeFakeIpc`) already
      // resolves `{ ok: true }` with no `reply` field — used as-is here,
      // never overridden, to prove this exact shape.
      await act(async () => { result.current.addReply('c-1', 'user', 'hi'); await Promise.resolve(); });
      expect(result.current.comments[0].replies).toHaveLength(1);
      const localId = result.current.comments[0].replies[0].id;
      expect(localId).toMatch(/^r-/);

      // The write already committed to disk before the (unenriched) response
      // resolved — the next push's own fresh `list()` read already contains
      // the real, persisted reply.
      ipc.list.mockResolvedValueOnce({
        ok: true,
        comments: [{
          id: 'c-1', path: 'unenriched.md',
          selector: { kind: 'text', selector: { type: 'TextQuoteSelector', exact: 'x', prefix: '', suffix: '', occurrence: 0 } },
          text: 'note', author: 'user', createdAt: 1, resolved: false, history: [],
          replies: [{ id: 'w-1-r1', author: 'user', text: 'hi', createdAt: 500 }],
        }],
      });
      await act(async () => { emitChanged('unenriched.md', '/proj'); await Promise.resolve(); await Promise.resolve(); });
      expect(result.current.comments[0].replies).toHaveLength(1);
      expect(result.current.comments[0].replies[0].id).toBe('w-1-r1');
    });
  });

  it('resolveComment / reopenComment round-trip through the real channels and honor Retry, via the comment\'s own inline error', async () => {
    const { ipc } = installIpc();
    ipc.list.mockResolvedValueOnce({
      ok: true,
      comments: [{
        id: 'c-1', path: 'resolve.md',
        selector: { kind: 'text', selector: { type: 'TextQuoteSelector', exact: 'x', prefix: '', suffix: '', occurrence: 0 } },
        text: 'note', author: 'user', createdAt: 1, replies: [], resolved: false, history: [],
      }],
    });
    const { result } = renderHook(() => useDocComments('resolve.md', '/proj'));
    await waitFor(() => expect(result.current.comments).toHaveLength(1));
    ipc.resolve.mockResolvedValueOnce({ ok: false, error: 'lock-timeout' });
    act(() => { resolveComment('c-1', 'user'); });
    expect(result.current.comments[0].resolved).toBe(true); // optimistic
    await waitFor(() => expect(result.current.comments[0].resolved).toBe(false)); // rolled back
    expect(result.current.comments[0].error?.onRetry).toBeTypeOf('function');
    ipc.resolve.mockResolvedValueOnce({ ok: true });
    act(() => { result.current.comments[0].error!.onRetry(); });
    await waitFor(() => expect(result.current.comments[0].resolved).toBe(true));
    expect(ipc.resolve).toHaveBeenCalledTimes(2);
  });

  // A refresh landing mid-mutation: failure must re-list, not roll back to the stale snapshot.
  it('a mutation failure re-lists instead of rolling back to a stale snapshot when a refresh landed mid-flight (F9)', async () => {
    const { ipc, emitChanged } = installIpc();
    ipc.list.mockResolvedValueOnce({
      ok: true,
      comments: [{
        id: 'c-1', path: 'stale.md',
        selector: { kind: 'text', selector: { type: 'TextQuoteSelector', exact: 'x', prefix: '', suffix: '', occurrence: 0 } },
        text: 'original', author: 'user', createdAt: 1, replies: [], resolved: false, history: [],
      }],
    });
    const { result } = renderHook(() => useDocComments('stale.md', '/proj'));
    await waitFor(() => expect(result.current.comments).toHaveLength(1));

    // Hold resolve() open so a refresh can land while it's still in flight.
    let resolveResolve!: (v: { ok: false; error: string }) => void;
    ipc.resolve.mockReturnValueOnce(new Promise((resolve) => { resolveResolve = resolve; }));
    act(() => { resolveComment('c-1', 'user'); });
    expect(result.current.comments[0].resolved).toBe(true); // optimistic

    // A refresh lands mid-flight with NEWER server truth (someone else edited
    // the text too) — the eventual failure must not stomp this with `before`.
    ipc.list.mockResolvedValueOnce({
      ok: true,
      comments: [{
        id: 'c-1', path: 'stale.md',
        selector: { kind: 'text', selector: { type: 'TextQuoteSelector', exact: 'x', prefix: '', suffix: '', occurrence: 0 } },
        text: 'edited elsewhere', author: 'user', createdAt: 1, replies: [], resolved: true, history: [],
      }],
    });
    await act(async () => { emitChanged('stale.md', '/proj'); await Promise.resolve(); await Promise.resolve(); });
    await waitFor(() => expect(result.current.comments[0].text).toBe('edited elsewhere'));

    // NOW the resolve() call fails — a naive rollback to the captured
    // `before` (text: 'original', resolved: false) would silently discard
    // the refresh that just landed. Instead it re-lists.
    ipc.list.mockResolvedValueOnce({
      ok: true,
      comments: [{
        id: 'c-1', path: 'stale.md',
        selector: { kind: 'text', selector: { type: 'TextQuoteSelector', exact: 'x', prefix: '', suffix: '', occurrence: 0 } },
        text: 'edited elsewhere', author: 'user', createdAt: 1, replies: [], resolved: true, history: [],
      }],
    });
    await act(async () => { resolveResolve({ ok: false, error: 'lock-timeout' }); await Promise.resolve(); await Promise.resolve(); });
    await waitFor(() => expect(result.current.comments[0].text).toBe('edited elsewhere'));
    expect(result.current.comments[0].error?.message).toBeTruthy();
  });

  it('clearFocus commits a still-uncommitted draft\'s typed text immediately (Enter / "Comment" / click-away)', async () => {
    const { ipc } = installIpc();
    const { result } = renderHook(() => useDocComments('flush.md', '/proj'));
    act(() => { result.current.addComment('q', 'flush.md'); });
    const id = result.current.comments[0].id;
    act(() => { result.current.setCommentText(id, 'typed fast'); });
    act(() => { result.current.clearFocus(); });
    await waitFor(() => expect(ipc.add).toHaveBeenCalledTimes(1));
    expect(ipc.add).toHaveBeenCalledWith('flush.md', expect.anything(), 'typed fast', 'user', '/proj', id);
  });
});

// Edit/delete: the same optimistic update, rollback and inline error.
describe('useDocComments — editComment/editReply/deleteComment/deleteReply', () => {
  function seedThread(ipc: ReturnType<typeof makeFakeIpc>['ipc'], path: string, replies: any[] = []) {
    ipc.list.mockResolvedValueOnce({
      ok: true,
      comments: [{
        id: 'c-1', path,
        selector: { kind: 'text', selector: { type: 'TextQuoteSelector', exact: 'x', prefix: '', suffix: '', occurrence: 0 } },
        text: 'original text', author: 'user', createdAt: 1, replies, resolved: false, history: [],
      }],
    });
  }

  it('editComment updates optimistically and calls docComments:edit with the trimmed text', async () => {
    const { ipc } = installIpc();
    seedThread(ipc, 'edit.md');
    const { result } = renderHook(() => useDocComments('edit.md', '/proj'));
    await waitFor(() => expect(result.current.comments).toHaveLength(1));
    act(() => { result.current.editComment('c-1', '  a better note  '); });
    expect(result.current.comments[0].text).toBe('a better note'); // optimistic, trimmed
    await waitFor(() => expect(ipc.edit).toHaveBeenCalledWith('edit.md', 'c-1', 'a better note', '/proj'));
  });

  it('editComment does nothing for blank text — nothing to save', async () => {
    const { ipc } = installIpc();
    seedThread(ipc, 'edit-blank.md');
    const { result } = renderHook(() => useDocComments('edit-blank.md', '/proj'));
    await waitFor(() => expect(result.current.comments).toHaveLength(1));
    act(() => { result.current.editComment('c-1', '   '); });
    expect(result.current.comments[0].text).toBe('original text');
    expect(ipc.edit).not.toHaveBeenCalled();
  });

  it('a failed editComment rolls back to the pre-edit text and attaches a retryable error', async () => {
    const { ipc } = installIpc();
    seedThread(ipc, 'edit-fail.md');
    const { result } = renderHook(() => useDocComments('edit-fail.md', '/proj'));
    await waitFor(() => expect(result.current.comments).toHaveLength(1));
    ipc.edit.mockResolvedValueOnce({ ok: false, error: 'lock-timeout' });
    act(() => { result.current.editComment('c-1', 'a doomed edit'); });
    expect(result.current.comments[0].text).toBe('a doomed edit'); // optimistic
    await waitFor(() => expect(result.current.comments[0].text).toBe('original text')); // rolled back
    expect(result.current.comments[0].error?.onRetry).toBeTypeOf('function');
    ipc.edit.mockResolvedValueOnce({ ok: true });
    act(() => { result.current.comments[0].error!.onRetry(); });
    await waitFor(() => expect(result.current.comments[0].text).toBe('a doomed edit'));
    expect(ipc.edit).toHaveBeenCalledTimes(2);
  });

  it('deleteComment removes the WHOLE thread optimistically and calls docComments:delete (E-3: first comment = whole thread)', async () => {
    const { ipc } = installIpc();
    seedThread(ipc, 'delete.md', [{ id: 'c-1-r1', author: 'user', text: 'a reply', createdAt: 2 }]);
    const { result } = renderHook(() => useDocComments('delete.md', '/proj'));
    await waitFor(() => expect(result.current.comments).toHaveLength(1));
    act(() => { result.current.deleteComment('c-1'); });
    // The comment AND its reply are both gone in one optimistic update — a
    // thread's replies live nested inside it, so nothing separate is needed
    // to cascade the delete.
    expect(result.current.comments).toHaveLength(0);
    await waitFor(() => expect(ipc.delete).toHaveBeenCalledWith('delete.md', 'c-1', '/proj'));
  });

  it('a failed deleteComment restores the comment with its replies intact, and attaches a retryable error', async () => {
    const { ipc } = installIpc();
    seedThread(ipc, 'delete-fail.md', [{ id: 'c-1-r1', author: 'user', text: 'a reply', createdAt: 2 }]);
    const { result } = renderHook(() => useDocComments('delete-fail.md', '/proj'));
    await waitFor(() => expect(result.current.comments).toHaveLength(1));
    ipc.delete.mockResolvedValueOnce({ ok: false, error: 'lock-timeout' });
    act(() => { result.current.deleteComment('c-1'); });
    expect(result.current.comments).toHaveLength(0); // optimistic
    await waitFor(() => expect(result.current.comments).toHaveLength(1)); // restored
    expect(result.current.comments[0].replies).toHaveLength(1); // WITH its reply
    expect(result.current.comments[0].error?.onRetry).toBeTypeOf('function');
    ipc.delete.mockResolvedValueOnce({ ok: true });
    act(() => { result.current.comments[0].error!.onRetry(); });
    await waitFor(() => expect(result.current.comments).toHaveLength(0));
  });

  it('editReply updates one reply\'s text and calls docComments:edit-reply, leaving the comment\'s own text untouched', async () => {
    const { ipc } = installIpc();
    seedThread(ipc, 'edit-reply.md', [
      { id: 'c-1-r1', author: 'user', text: 'first reply', createdAt: 2 },
      { id: 'c-1-r2', author: 'assistant', text: 'second reply', createdAt: 3 },
    ]);
    const { result } = renderHook(() => useDocComments('edit-reply.md', '/proj'));
    await waitFor(() => expect(result.current.comments[0].replies).toHaveLength(2));
    act(() => { result.current.editReply('c-1', 'c-1-r1', 'edited first reply'); });
    expect(result.current.comments[0].replies[0].text).toBe('edited first reply');
    expect(result.current.comments[0].replies[1].text).toBe('second reply'); // untouched
    expect(result.current.comments[0].text).toBe('original text'); // untouched
    await waitFor(() => expect(ipc.editReply).toHaveBeenCalledWith('edit-reply.md', 'c-1', 'c-1-r1', 'edited first reply', '/proj'));
  });

  it('deleteReply removes only that reply and calls docComments:delete-reply', async () => {
    const { ipc } = installIpc();
    seedThread(ipc, 'delete-reply.md', [
      { id: 'c-1-r1', author: 'user', text: 'keep me', createdAt: 2 },
      { id: 'c-1-r2', author: 'user', text: 'delete me', createdAt: 3 },
    ]);
    const { result } = renderHook(() => useDocComments('delete-reply.md', '/proj'));
    await waitFor(() => expect(result.current.comments[0].replies).toHaveLength(2));
    act(() => { result.current.deleteReply('c-1', 'c-1-r2'); });
    expect(result.current.comments[0].replies.map((r: any) => r.id)).toEqual(['c-1-r1']);
    await waitFor(() => expect(ipc.deleteReply).toHaveBeenCalledWith('delete-reply.md', 'c-1', 'c-1-r2', '/proj'));
  });

  it('a failed deleteReply restores just that reply, and Retry replays the same call', async () => {
    const { ipc } = installIpc();
    seedThread(ipc, 'delete-reply-fail.md', [{ id: 'c-1-r1', author: 'user', text: 'a reply', createdAt: 2 }]);
    const { result } = renderHook(() => useDocComments('delete-reply-fail.md', '/proj'));
    await waitFor(() => expect(result.current.comments[0].replies).toHaveLength(1));
    ipc.deleteReply.mockResolvedValueOnce({ ok: false, error: 'lock-timeout' });
    act(() => { result.current.deleteReply('c-1', 'c-1-r1'); });
    expect(result.current.comments[0].replies).toHaveLength(0); // optimistic
    await waitFor(() => expect(result.current.comments[0].replies).toHaveLength(1)); // rolled back
    expect(result.current.comments[0].error?.onRetry).toBeTypeOf('function');
    ipc.deleteReply.mockResolvedValueOnce({ ok: true });
    act(() => { result.current.comments[0].error!.onRetry(); });
    await waitFor(() => expect(result.current.comments[0].replies).toHaveLength(0));
  });

  // A reply still in flight from `addReply` (no persisted id yet) has
  // nothing on the server for edit-reply/delete-reply to act on — both are
  // handled purely locally, with no IPC call at all.
  it('editing or deleting a reply that is still in flight from addReply never calls the server', async () => {
    const { ipc } = installIpc();
    seedThread(ipc, 'in-flight.md');
    const { result } = renderHook(() => useDocComments('in-flight.md', '/proj'));
    await waitFor(() => expect(result.current.comments).toHaveLength(1));
    ipc.reply.mockReturnValueOnce(new Promise(() => {})); // never resolves during this test
    act(() => { result.current.addReply('c-1', 'user', 'still in flight'); });
    const localReplyId = result.current.comments[0].replies[0].id;
    expect(localReplyId).toMatch(/^r-/);

    act(() => { result.current.editReply('c-1', localReplyId, 'edited while in flight'); });
    expect(result.current.comments[0].replies[0].text).toBe('edited while in flight');
    expect(ipc.editReply).not.toHaveBeenCalled();

    act(() => { result.current.deleteReply('c-1', localReplyId); });
    expect(result.current.comments[0].replies).toHaveLength(0);
    expect(ipc.deleteReply).not.toHaveBeenCalled();
  });

  it('deleteComment on a NEVER-PERSISTED draft removes it locally with no IPC round trip at all', async () => {
    const { ipc } = installIpc();
    const { result } = renderHook(() => useDocComments('draft-delete.md', '/proj'));
    let id = '';
    act(() => { id = result.current.addComment('the quote', 'draft-delete.md'); });
    act(() => { result.current.setCommentText(id, 'never sent'); });
    act(() => { result.current.deleteComment(id); });
    expect(result.current.comments).toHaveLength(0);
    expect(ipc.delete).not.toHaveBeenCalled();
    expect(ipc.add).not.toHaveBeenCalled();
  });
});

// Closing the last viewer COMMITS a non-empty draft (typing never persists by itself) and
// discards only an empty one.
describe('useDocComments — the last viewer closing commits a non-empty draft instead of losing it (F5)', () => {
  it('commits (docComments:add) a draft with real typed text when the last viewer unmounts', async () => {
    const { ipc } = installIpc();
    const { result, unmount } = renderHook(() => useDocComments('unmounted.md', '/proj'));
    let id = '';
    act(() => { id = result.current.addComment('q', 'unmounted.md'); });
    act(() => { result.current.setCommentText(id, 'typed then closed'); });
    unmount();
    await waitFor(() => expect(ipc.add).toHaveBeenCalledTimes(1));
    expect(ipc.add).toHaveBeenCalledWith('unmounted.md', expect.anything(), 'typed then closed', 'user', '/proj', id);
  });

  it('discards (no IPC) a draft that is still empty when the last viewer unmounts', async () => {
    const { ipc } = installIpc();
    const { result, unmount } = renderHook(() => useDocComments('empty-unmount.md', '/proj'));
    act(() => { result.current.addComment('q', 'empty-unmount.md'); });
    unmount();
    await waitFor(() => expect(ipc.unwatch).toHaveBeenCalledTimes(1));
    expect(ipc.add).not.toHaveBeenCalled();
  });

  it('a non-last viewer unmounting neither commits nor discards a shared draft', async () => {
    vi.useFakeTimers();
    const { ipc } = installIpc();
    const first = renderHook(() => useDocComments('shared-draft.md', '/proj'));
    const second = renderHook(() => useDocComments('shared-draft.md', '/proj'));
    let id = '';
    act(() => { id = first.result.current.addComment('q', 'shared-draft.md'); });
    act(() => { first.result.current.setCommentText(id, 'typed'); });
    first.unmount(); // NOT the last viewer — second is still mounted
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(ipc.add).not.toHaveBeenCalled();
    // The draft is still there, with its typed text intact, for the
    // remaining viewer to commit or cancel.
    expect(second.result.current.comments.find((c) => c.id === id)?.text).toBe('typed');
    second.unmount();
  });
});

// A hidden-but-mounted viewer must not keep a live watch.
describe('useDocComments — pauses the watch while off screen (F6)', () => {
  it('unwatches when OnScreenContext flips to false, and re-lists/re-watches on returning', async () => {
    const { ipc } = installIpc();
    // `renderHook`'s `wrapper` option only ever receives `children` (never the
    // hook's own render props), so the context value it provides is driven by
    // a closure variable read fresh on every `rerender()`, not by a prop.
    let onScreen = true;
    function Wrapper({ children }: { children?: unknown }) {
      return <OnScreenContext.Provider value={onScreen}>{children as any}</OnScreenContext.Provider>;
    }
    const { rerender } = renderHook(() => useDocComments('bg.md', '/proj'), { wrapper: Wrapper as any });
    await waitFor(() => expect(ipc.watch).toHaveBeenCalledTimes(1));
    expect(ipc.list).toHaveBeenCalledTimes(1);

    onScreen = false;
    rerender();
    await waitFor(() => expect(ipc.unwatch).toHaveBeenCalledTimes(1));

    onScreen = true;
    rerender();
    await waitFor(() => expect(ipc.watch).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(ipc.list).toHaveBeenCalledTimes(2));
  });
});

// An entry with no subscriber and no comments is pruned; seen via `showResolved` resetting.
describe('useDocComments — prunes an unused (project, path) entry (F8)', () => {
  it('forgets a toggled showResolved flag once the file has zero comments and no viewers', async () => {
    const { ipc } = installIpc();
    const first = renderHook(() => useDocComments('prune-me.md', '/proj'));
    await waitFor(() => expect(ipc.list).toHaveBeenCalledTimes(1));
    act(() => { first.result.current.setShowResolved(true); });
    expect(first.result.current.showResolved).toBe(true);
    first.unmount();
    await waitFor(() => expect(ipc.unwatch).toHaveBeenCalledTimes(1));

    // Re-mount the SAME key — with zero comments, the entry should have been
    // pruned on unmount, so this is a fresh default, not the old `true`.
    const second = renderHook(() => useDocComments('prune-me.md', '/proj'));
    expect(second.result.current.showResolved).toBe(false);
  });
});

describe('useDocComments — no re-render storms (performance.md rule 3)', () => {
  it('a mutation on one path does not re-render a hook mounted on a different path', async () => {
    const { ipc } = installIpc();
    let rendersB = 0;
    const hookB = renderHook(() => { rendersB += 1; return useDocComments('path-b.md', '/proj'); });
    await waitFor(() => expect(ipc.list).toHaveBeenCalledWith('path-b.md', '/proj'));
    const rendersAfterMount = rendersB;

    const hookA = renderHook(() => useDocComments('path-a.md', '/proj'));
    await waitFor(() => expect(ipc.list).toHaveBeenCalledWith('path-a.md', '/proj'));

    act(() => { hookA.result.current.addComment('quote', 'path-a.md'); });
    act(() => { resolveComment(hookA.result.current.comments[0]?.id ?? 'missing', 'user'); });

    // path-b's hook never re-rendered from path-a's own changes.
    expect(rendersB).toBe(rendersAfterMount);
    expect(hookB.result.current.comments).toHaveLength(0);
  });
});
