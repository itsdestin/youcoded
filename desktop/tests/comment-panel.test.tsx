// @vitest-environment jsdom
// The comment panel in the window: the store behind it (list, watch, add, reply, resolve, edit, delete, roll back) run
// against a FAKE window.claude.docComments bridge, and the cards a person clicks (Edit, Delete, the "Editing" pill)
// wired to that same real store the way the code-file rail wires them, plus the hover card that reuses them.
// The main-process side (what lands on disk) is covered by commenting-on-a-document.test.ts and friends.
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { __resetDocCommentsStoreForTest, resolveComment, useDocComments, type DocComment } from '../src/renderer/state/doc-comments-store';
import { OnScreenContext } from '../src/renderer/state/on-screen-context';
import { CommentCard } from '../src/renderer/components/comments/CommentCard';
import { HighlightHoverCard } from '../src/renderer/components/comments/HighlightHoverCard';
import { getByHint, queryByHint } from './helpers/hint-queries';

type Result = { ok: true; id?: string; reply?: any } | { ok: false; error?: string };

function makeFakeIpc() {
  const listeners = new Set<(evt: { path: string; projectRoot?: string }) => void>();
  const ok = async (): Promise<Result> => ({ ok: true });
  const ipc = {
    list: vi.fn(async (_p: string, _root?: string): Promise<{ ok: true; comments: any[] }> => ({ ok: true, comments: [] })),
    // Like the real server, echoes the CALLER's id back (docx/xlsx override this: they mint their own).
    add: vi.fn(async (_p: string, _sel: unknown, _t: string, _a: string, _root?: string, id?: string): Promise<Result> => ({ ok: true, id })),
    reply: vi.fn(ok), resolve: vi.fn(ok), reopen: vi.fn(ok), move: vi.fn(ok),
    edit: vi.fn(ok), editReply: vi.fn(ok), delete: vi.fn(ok), deleteReply: vi.fn(ok), watch: vi.fn(ok), unwatch: vi.fn(ok),
    onChanged: vi.fn((cb: (evt: { path: string; projectRoot?: string }) => void) => { listeners.add(cb); return () => { listeners.delete(cb); }; }),
  };
  return { ipc, emitChanged: (path: string, root?: string) => listeners.forEach((cb) => cb({ path, projectRoot: root })) };
}
type Ipc = ReturnType<typeof makeFakeIpc>['ipc'];
function installIpc() { const fake = makeFakeIpc(); (window as any).claude = { docComments: fake.ipc }; return fake; }

const quoteSel = (exact: string) => ({ kind: 'text', selector: { type: 'TextQuoteSelector', exact, prefix: '', suffix: '', occurrence: 0 } });
/** A comment as the server lists it. */
const rec = (id: string, path: string, o: Record<string, unknown> = {}) => ({
  id, path, selector: quoteSel('x'), text: 'note', author: 'user', createdAt: 1, replies: [], resolved: false, history: [], ...o,
});
const reply = (id: string, text: string, author: 'user' | 'assistant' = 'user', createdAt = 2) => ({ id, author, text, createdAt });
const listOnce = (ipc: Ipc, ...comments: any[]) => ipc.list.mockResolvedValueOnce({ ok: true, comments });
const pending = <T,>() => { let resolve!: (v: T) => void; const p = new Promise<T>((r) => { resolve = r; }); return { p, resolve }; };
const settle = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
const tick = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
/** A pushed "this file changed" notice, followed by the re-list it triggers (flushed by hand under fake timers). */
const push = (emit: () => void) => act(async () => { emit(); await Promise.resolve(); await Promise.resolve(); });

async function mountSeeded(path: string, comments: any[] = [rec('c-1', path)], root = '/proj') {
  const fake = installIpc();
  listOnce(fake.ipc, ...comments);
  const hook = renderHook(() => useDocComments(path, root));
  await waitFor(() => expect(hook.result.current.comments).toHaveLength(comments.length));
  return { ...fake, ...hook };
}
const draftWithText = (result: any, quote: string, path: string, text: string) => {
  let id = '';
  act(() => { id = result.current.addComment(quote, path); });
  act(() => { result.current.setCommentText(id, text); });
  return id;
};
const replyIds = (result: any) => result.current.comments[0].replies.map((r: any) => r.id);

afterEach(() => {
  cleanup();
  __resetDocCommentsStoreForTest();
  delete (window as any).claude;
  vi.useRealTimers();
});

describe('opening a file and keeping its comments live', () => {
  it('lists on open, re-lists when someone else changes the file, ignores other files, and unwatches when the last viewer leaves', async () => {
    const { ipc, emitChanged } = installIpc();
    listOnce(ipc, rec('c-1', 'a.md', { selector: quoteSel('hello') }));
    const first = renderHook(() => useDocComments('a.md', '/proj'));
    await waitFor(() => expect(first.result.current.comments[0]).toMatchObject({ id: 'c-1', quote: 'hello', text: 'note' }));
    expect(ipc.list).toHaveBeenCalledWith('a.md', '/proj');

    // A file nobody has open is ignored; this one is re-listed and shows the assistant's new comment.
    act(() => emitChanged('closed.md', '/proj'));
    expect(ipc.list).toHaveBeenCalledTimes(1);
    listOnce(ipc, rec('c-1', 'a.md'), rec('c-2', 'a.md', { text: 'from elsewhere', author: 'assistant', createdAt: 2 }));
    act(() => emitChanged('a.md', '/proj'));
    await waitFor(() => expect(first.result.current.comments.some((c) => c.id === 'c-2')).toBe(true));

    // Two viewers share one watch; it ends only when the last leaves.
    const second = renderHook(() => useDocComments('a.md', '/proj'));
    expect(ipc.watch).toHaveBeenCalledTimes(1);
    first.unmount();
    expect(ipc.unwatch).not.toHaveBeenCalled();
    second.unmount();
    await waitFor(() => expect(ipc.unwatch).toHaveBeenCalledTimes(1));
  });

  // WHY: every store map is keyed by (projectRoot, path), so two projects with the same relative filename must never merge.
  it('two projects that share a file name never mix: lists, pushes, watches and new comments stay apart', async () => {
    const { ipc, emitChanged } = installIpc();
    ipc.list.mockImplementation(async (path: string, root?: string) => ({
      ok: true, comments: [rec(root === '/proj-a' ? 'c-a' : 'c-b', path, { text: root === '/proj-a' ? 'from A' : 'from B' })],
    }));
    const a = renderHook(() => useDocComments('README.md', '/proj-a'));
    const b = renderHook(() => useDocComments('README.md', '/proj-b'));
    await waitFor(() => expect(a.result.current.comments).toHaveLength(1));
    await waitFor(() => expect(b.result.current.comments).toHaveLength(1));
    expect([a.result.current.comments[0].text, b.result.current.comments[0].text]).toEqual(['from A', 'from B']);

    act(() => emitChanged('README.md', '/proj-a'));
    await waitFor(() => expect(ipc.list).toHaveBeenCalledTimes(3));
    expect(ipc.list).toHaveBeenLastCalledWith('README.md', '/proj-a');

    const id = draftWithText(a.result, 'quote', 'README.md', 'hello from A');
    act(() => { a.result.current.commitDraft(id); });
    await waitFor(() => expect(ipc.add).toHaveBeenCalledWith('README.md', expect.anything(), 'hello from A', 'user', '/proj-a', id));
    expect(b.result.current.comments.map((c) => c.id)).not.toContain(id);

    a.unmount();
    await waitFor(() => expect(ipc.unwatch).toHaveBeenCalledTimes(1));
    expect(ipc.unwatch).toHaveBeenCalledWith('README.md', '/proj-a'); // B keeps its own watch
    b.unmount();
    await waitFor(() => expect(ipc.unwatch).toHaveBeenCalledWith('README.md', '/proj-b'));
  });

  // WHY: a hidden-but-mounted viewer (a background chat) must not keep a live watch running.
  it('a hidden panel stops watching and catches up when it returns; an emptied closed file forgets its toggle; other files never re-render it', async () => {
    const { ipc } = installIpc();
    let onScreen = true; // renderHook's wrapper only gets children, so the flag is read from a closure on each rerender
    const Wrapper = ({ children }: { children?: React.ReactNode }) => <OnScreenContext.Provider value={onScreen}>{children}</OnScreenContext.Provider>;
    const bg = renderHook(() => useDocComments('bg.md', '/proj'), { wrapper: Wrapper });
    await waitFor(() => expect(ipc.watch).toHaveBeenCalledTimes(1));
    onScreen = false; bg.rerender();
    await waitFor(() => expect(ipc.unwatch).toHaveBeenCalledTimes(1));
    onScreen = true; bg.rerender();
    await waitFor(() => expect(ipc.watch).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(ipc.list).toHaveBeenCalledTimes(2));
    bg.unmount();

    // Observed through showResolved, which returns to its default once an entry (no viewer, no comments) is pruned.
    const prune = renderHook(() => useDocComments('prune-me.md', '/proj'));
    act(() => { prune.result.current.setShowResolved(true); });
    expect(prune.result.current.showResolved).toBe(true);
    prune.unmount();
    expect(renderHook(() => useDocComments('prune-me.md', '/proj')).result.current.showResolved).toBe(false);

    let rendersB = 0;
    const hookB = renderHook(() => { rendersB += 1; return useDocComments('path-b.md', '/proj'); });
    await waitFor(() => expect(ipc.list).toHaveBeenCalledWith('path-b.md', '/proj'));
    const before = rendersB;
    const hookA = renderHook(() => useDocComments('path-a.md', '/proj'));
    act(() => { hookA.result.current.addComment('quote', 'path-a.md'); });
    act(() => { resolveComment(hookA.result.current.comments[0].id, 'user'); });
    expect(rendersB).toBe(before);
    expect(hookB.result.current.comments).toHaveLength(0);
  });
});

describe('writing a new comment', () => {
  it('works with no bridge at all; typing sends nothing; committing saves the whole text under the id the panel minted', async () => {
    delete (window as any).claude;
    expect(renderHook(() => useDocComments('no-bridge.md', '/proj')).result.current.addComment('quote', 'no-bridge.md')).toBeTruthy();
    cleanup();

    vi.useFakeTimers();
    const { ipc } = installIpc();
    const { result } = renderHook(() => useDocComments('draft.md', '/proj'));
    const id = draftWithText(result, 'the quote', 'draft.md', 'h');
    expect(id).toMatch(/^c-/);
    // WHY: typing once re-armed a debounced add per keystroke, so a pause mid-sentence saved a truncated prefix.
    await tick(2000);
    act(() => { result.current.setCommentText(id, 'hello'); });
    await tick(2000);
    expect(ipc.add).not.toHaveBeenCalled();
    act(() => { result.current.commitDraft(id); });
    await tick();
    expect(ipc.add).toHaveBeenCalledTimes(1);
    expect(ipc.add).toHaveBeenCalledWith('draft.md', expect.objectContaining({ kind: 'text' }), 'hello', 'user', '/proj', id);
    expect(result.current.comments).toHaveLength(1); // the panel's id IS the saved id: no swap
    expect(result.current.comments[0]).toMatchObject({ id, text: 'hello' });
  });

  // WHY: click-away and unmount both commit the same draft; while the first add is still in flight the second
  // must not send another add (the comment would be saved twice).
  it('committing a draft again while its first save is still in flight does not save it twice', async () => {
    vi.useFakeTimers();
    const { ipc } = installIpc();
    const add = pending<{ ok: true; id: string }>();
    const { result } = renderHook(() => useDocComments('dbl.md', '/proj'));
    const id = draftWithText(result, 'q', 'dbl.md', 'hello');
    ipc.add.mockReturnValueOnce(add.p);
    act(() => { result.current.commitDraft(id); });
    act(() => { result.current.commitDraft(id); });
    await tick();
    expect(ipc.add).toHaveBeenCalledTimes(1);
    await act(async () => { add.resolve({ ok: true, id }); await Promise.resolve(); });
    await tick();
    expect(ipc.add).toHaveBeenCalledTimes(1);
  });

  it('a Word/Excel file that mints its own id replaces the draft id; a refresh landing first never leaves the comment twice', async () => {
    vi.useFakeTimers();
    const { ipc, emitChanged } = installIpc();
    ipc.add.mockResolvedValueOnce({ ok: true, id: 'w-42' });
    const docx = renderHook(() => useDocComments('brief.docx', '/proj'));
    act(() => { docx.result.current.commitDraft(draftWithText(docx.result, 'the quote', 'brief.docx', 'hello')); });
    await tick();
    expect(docx.result.current.comments.map((c) => c.id)).toEqual(['w-42']);

    // WHY: renaming the placeholder unconditionally once made a second element with the same id (React duplicate-key crash).
    const race = renderHook(() => useDocComments('race.md', '/proj'));
    await tick();
    const id = draftWithText(race.result, 'the quote', 'race.md', 'racing');
    const add = pending<{ ok: true; id: string }>();
    ipc.add.mockReturnValueOnce(add.p);
    act(() => { race.result.current.commitDraft(id); });
    await tick();
    listOnce(ipc, rec('server-won', 'race.md', { selector: quoteSel('the quote'), text: 'racing', createdAt: 5 }));
    await push(() => emitChanged('race.md', '/proj'));
    expect(race.result.current.comments.some((c) => c.id === 'server-won')).toBe(true);
    await act(async () => { add.resolve({ ok: true, id: 'server-won' }); await Promise.resolve(); });
    expect(race.result.current.comments.map((c) => c.id)).toEqual(['server-won']);
  });

  it('empty and cancelled drafts never reach the server, and an outside change mid-draft leaves the draft text alone', async () => {
    vi.useFakeTimers();
    const { ipc, emitChanged } = installIpc();
    const { result } = renderHook(() => useDocComments('d.md', '/proj'));
    act(() => { result.current.addComment('quote', 'd.md'); });
    await tick(1000);
    expect(ipc.add).not.toHaveBeenCalled(); // still empty
    const typed = draftWithText(result, 'the quote', 'd.md', 'never mind');
    act(() => { result.current.removeComment(typed); });
    const typed2 = draftWithText(result, 'the quote', 'd.md', 'never sent');
    act(() => { result.current.deleteComment(typed2); });
    await tick(2000);
    expect(ipc.add).not.toHaveBeenCalled();
    expect(ipc.delete).not.toHaveBeenCalled(); // the server never heard of a draft
    expect(result.current.comments.map((c) => c.text)).toEqual(['']);

    const mid = draftWithText(result, 'q2', 'd.md', 'still typing this');
    listOnce(ipc, rec('c-unrelated', 'd.md', { text: "someone else's", author: 'assistant', createdAt: 2 }));
    await push(() => emitChanged('d.md', '/proj'));
    expect(result.current.comments.find((c) => c.id === mid)?.text).toBe('still typing this');
    expect(result.current.comments.some((c) => c.id === 'c-unrelated')).toBe(true);
    expect(ipc.add).not.toHaveBeenCalled();
  });

  it('a refused save keeps the draft with Try again, which repeats the same call; click-away saves a draft at once', async () => {
    vi.useFakeTimers();
    const { ipc } = installIpc();
    const { result } = renderHook(() => useDocComments('failed-add.md', '/proj'));
    ipc.add.mockResolvedValueOnce({ ok: false, error: 'lock-timeout' });
    const id = draftWithText(result, 'the quote', 'failed-add.md', 'hello');
    act(() => { result.current.commitDraft(id); });
    await tick();
    expect(result.current.comments[0]).toMatchObject({ id, text: 'hello' });
    expect(result.current.comments[0].error).toBeDefined();
    await act(async () => { result.current.comments[0].error!.onRetry(); await Promise.resolve(); await Promise.resolve(); });
    expect(result.current.comments[0].error).toBeUndefined();
    expect(ipc.add).toHaveBeenCalledTimes(2);

    const flush = draftWithText(result, 'q', 'failed-add.md', 'typed fast');
    act(() => { result.current.clearFocus(); });
    await tick();
    expect(ipc.add).toHaveBeenLastCalledWith('failed-add.md', expect.anything(), 'typed fast', 'user', '/proj', flush);
  });

  // WHY: typing no longer auto-saves, so closing the file used to throw away real typed text.
  it('closing the file saves a typed draft, drops an empty one, and a viewer that is not the last changes nothing', async () => {
    vi.useFakeTimers();
    const { ipc } = installIpc();
    const typed = renderHook(() => useDocComments('typed.md', '/proj'));
    const id = draftWithText(typed.result, 'q', 'typed.md', 'typed then closed');
    typed.unmount();
    await tick();
    expect(ipc.add).toHaveBeenCalledWith('typed.md', expect.anything(), 'typed then closed', 'user', '/proj', id);

    const empty = renderHook(() => useDocComments('empty.md', '/proj'));
    act(() => { empty.result.current.addComment('q', 'empty.md'); });
    empty.unmount();
    await tick();
    expect(ipc.unwatch).toHaveBeenCalledWith('empty.md', '/proj');
    expect(ipc.add).toHaveBeenCalledTimes(1);

    const first = renderHook(() => useDocComments('shared.md', '/proj'));
    const second = renderHook(() => useDocComments('shared.md', '/proj'));
    const shared = draftWithText(first.result, 'q', 'shared.md', 'typed');
    first.unmount();
    // settle: give a wrongly-triggered save every chance to fire before checking nothing was sent
    await tick(2000);
    expect(ipc.add).toHaveBeenCalledTimes(1);
    expect(second.result.current.comments.find((c) => c.id === shared)?.text).toBe('typed');
  });
});

describe('replying and resolving', () => {
  it('a refused reply shows at once, then is taken back with an error', async () => {
    const { ipc, result } = await mountSeeded('thread.md');
    ipc.reply.mockResolvedValueOnce({ ok: false, error: 'comment-not-found' });
    act(() => { result.current.addReply('c-1', 'user', 'a reply'); });
    expect(result.current.comments[0].replies).toHaveLength(1);
    expect(ipc.reply).toHaveBeenCalledWith('thread.md', 'c-1', 'a reply', 'user', '/proj');
    await waitFor(() => expect(result.current.comments[0].replies).toHaveLength(0));
    expect(result.current.comments[0].error).toBeDefined();
  });

  it.each([
    ['a Word reply id', 'w-3-r1', 'thread.docx'],
    ['an Excel reply id', 'xt-1-A1-04C1C54B-2744-A647-93D1-A99C27C7EFDC-r1', 'sheet.xlsx'],
  ])('the temporary reply is swapped for the saved one (%s)', async (_n, savedId, path) => {
    const { ipc, result } = await mountSeeded(path);
    const answer = pending<Result>();
    ipc.reply.mockReturnValueOnce(answer.p);
    act(() => { result.current.addReply('c-1', 'user', 'a reply'); });
    expect(replyIds(result)[0]).toMatch(/^r-/);
    await act(async () => { answer.resolve({ ok: true, reply: reply(savedId, 'a reply', 'user', 999) }); await Promise.resolve(); });
    expect(replyIds(result)).toEqual([savedId]);
  });

  // WHY separate tests: the store subscribes to the bridge's change push once, so each scenario needs a fresh store.
  it('a change push that lands before the reply answer never duplicates the reply', async () => {
    const early = await mountSeeded('race.md');
    const answer = pending<Result>();
    early.ipc.reply.mockReturnValueOnce(answer.p);
    act(() => { early.result.current.addReply('c-1', 'user', 'hello there'); });
    // The write succeeded; the watcher push simply arrived before the answer.
    listOnce(early.ipc, rec('c-1', 'race.md', { replies: [reply('w-1-r1', 'hello there', 'user', 500)] }));
    await push(() => early.emitChanged('race.md', '/proj'));
    expect(replyIds(early.result)).toEqual(['w-1-r1']);
    await act(async () => { answer.resolve({ ok: true, reply: reply('w-1-r1', 'hello there', 'user', 500) }); await Promise.resolve(); });
    expect(replyIds(early.result)).toEqual(['w-1-r1']);
  });

  it('an unrelated change while a reply is being saved keeps the reply visible', async () => {
    const busy = await mountSeeded('busy.md');
    busy.ipc.reply.mockReturnValueOnce(new Promise(() => {}));
    act(() => { busy.result.current.addReply('c-1', 'user', 'still typing this one'); });
    listOnce(busy.ipc, rec('c-1', 'busy.md', { text: 'edited by someone else' }));
    await push(() => busy.emitChanged('busy.md', '/proj'));
    expect(busy.result.current.comments[0].text).toBe('edited by someone else');
    expect(busy.result.current.comments[0].replies.map((r: any) => r.text)).toEqual(['still typing this one']);
  });

  it('two identical replies sent back to back each keep their own id', async () => {
    const dup = await mountSeeded('dup.md');
    const first = pending<Result>();
    const second = pending<Result>();
    dup.ipc.reply.mockReturnValueOnce(first.p);
    act(() => { dup.result.current.addReply('c-1', 'user', 'thanks'); });
    dup.ipc.reply.mockReturnValueOnce(second.p);
    act(() => { dup.result.current.addReply('c-1', 'user', 'thanks'); });
    expect(new Set(replyIds(dup.result)).size).toBe(2);
    // A real reply carries no client token, so the fresh read pairs by order (first in flight <-> earliest date).
    const r1 = reply('w-1-r1', 'thanks', 'user', 100);
    const r2 = reply('w-1-r2', 'thanks', 'user', 200);
    listOnce(dup.ipc, rec('c-1', 'dup.md', { replies: [r1, r2] }));
    await push(() => dup.emitChanged('dup.md', '/proj'));
    await act(async () => { second.resolve({ ok: true, reply: r2 }); await Promise.resolve(); });
    await act(async () => { first.resolve({ ok: true, reply: r1 }); await Promise.resolve(); });
    expect(replyIds(dup.result)).toEqual(['w-1-r1', 'w-1-r2']);
  });

  it('an answer carrying no saved reply is reconciled when the next push lands', async () => {
    const bare = await mountSeeded('unenriched.md');
    await act(async () => { bare.result.current.addReply('c-1', 'user', 'hi'); await Promise.resolve(); });
    expect(replyIds(bare.result)[0]).toMatch(/^r-/);
    listOnce(bare.ipc, rec('c-1', 'unenriched.md', { replies: [reply('w-1-r1', 'hi', 'user', 500)] }));
    await push(() => bare.emitChanged('unenriched.md', '/proj'));
    expect(replyIds(bare.result)).toEqual(['w-1-r1']);
  });

  it('a refused resolve is taken back, and Try again repeats it', async () => {
    const { ipc, result } = await mountSeeded('resolve.md');
    ipc.resolve.mockResolvedValueOnce({ ok: false, error: 'lock-timeout' });
    act(() => { resolveComment('c-1', 'user'); });
    expect(result.current.comments[0].resolved).toBe(true); // optimistic
    await waitFor(() => expect(result.current.comments[0].resolved).toBe(false));
    act(() => { result.current.comments[0].error!.onRetry(); });
    await waitFor(() => expect(result.current.comments[0].resolved).toBe(true));
    expect(ipc.resolve).toHaveBeenCalledTimes(2);
  });

  it('a failure after a newer refresh re-lists instead of restoring stale text', async () => {
    // WHY: a refresh landing mid-flight must not have the failure branch reapply a stale pre-mutation snapshot.
    const stale = await mountSeeded('stale.md', [rec('c-1', 'stale.md', { text: 'original' })]);
    const resolving = pending<{ ok: false; error: string }>();
    stale.ipc.resolve.mockReturnValueOnce(resolving.p);
    act(() => { resolveComment('c-1', 'user'); });
    const newer = rec('c-1', 'stale.md', { text: 'edited elsewhere', resolved: true });
    listOnce(stale.ipc, newer);
    await push(() => stale.emitChanged('stale.md', '/proj'));
    await waitFor(() => expect(stale.result.current.comments[0].text).toBe('edited elsewhere'));
    listOnce(stale.ipc, newer);
    await act(async () => { resolving.resolve({ ok: false, error: 'lock-timeout' }); await Promise.resolve(); await Promise.resolve(); });
    await waitFor(() => expect(stale.result.current.comments[0].text).toBe('edited elsewhere'));
    expect(stale.result.current.comments[0].error?.message).toBeTruthy();
  });
});

describe('editing and deleting in the store', () => {
  const seed = (path: string, replies: any[] = []) => mountSeeded(path, [rec('c-1', path, { text: 'original text', replies })]);

  it('an edit shows at once with trimmed text (blank does nothing); a refused edit is taken back, and Try again repeats it', async () => {
    const { ipc, result } = await seed('edit.md');
    act(() => { result.current.editComment('c-1', '   '); });
    expect(ipc.edit).not.toHaveBeenCalled();
    ipc.edit.mockResolvedValueOnce({ ok: false, error: 'lock-timeout' });
    act(() => { result.current.editComment('c-1', '  a better note  '); });
    expect(result.current.comments[0].text).toBe('a better note');
    expect(ipc.edit).toHaveBeenCalledWith('edit.md', 'c-1', 'a better note', '/proj');
    await waitFor(() => expect(result.current.comments[0].text).toBe('original text'));
    act(() => { result.current.comments[0].error!.onRetry(); });
    await waitFor(() => expect(result.current.comments[0].text).toBe('a better note'));
    expect(ipc.edit).toHaveBeenCalledTimes(2);
  });

  it('deleting removes the whole thread at once; a refusal puts it back intact with Try again', async () => {
    const { ipc, result } = await seed('delete.md', [reply('c-1-r1', 'a reply')]);
    ipc.delete.mockResolvedValueOnce({ ok: false, error: 'lock-timeout' });
    act(() => { result.current.deleteComment('c-1'); });
    expect(result.current.comments).toHaveLength(0);
    expect(ipc.delete).toHaveBeenCalledWith('delete.md', 'c-1', '/proj');
    await waitFor(() => expect(result.current.comments).toHaveLength(1));
    expect(result.current.comments[0].replies).toHaveLength(1);
    act(() => { result.current.comments[0].error!.onRetry(); });
    await waitFor(() => expect(result.current.comments).toHaveLength(0));
  });

  it('editing or deleting one reply leaves the others and the comment alone; a refused delete restores it', async () => {
    const { ipc, result } = await seed('replies.md', [reply('c-1-r1', 'keep me'), reply('c-1-r2', 'delete me', 'assistant', 3)]);
    act(() => { result.current.editReply('c-1', 'c-1-r1', 'edited first'); });
    expect(result.current.comments[0].replies.map((r: any) => r.text)).toEqual(['edited first', 'delete me']);
    expect(result.current.comments[0].text).toBe('original text');
    expect(ipc.editReply).toHaveBeenCalledWith('replies.md', 'c-1', 'c-1-r1', 'edited first', '/proj');

    ipc.deleteReply.mockResolvedValueOnce({ ok: false, error: 'lock-timeout' });
    act(() => { result.current.deleteReply('c-1', 'c-1-r2'); });
    expect(replyIds(result)).toEqual(['c-1-r1']);
    expect(ipc.deleteReply).toHaveBeenCalledWith('replies.md', 'c-1', 'c-1-r2', '/proj');
    await waitFor(() => expect(result.current.comments[0].replies).toHaveLength(2));
    act(() => { result.current.comments[0].error!.onRetry(); });
    await waitFor(() => expect(replyIds(result)).toEqual(['c-1-r1']));
  });

  // WHY: a reply still in flight from addReply has no server id yet, so editing or deleting it acts locally with no call.
  it('editing or deleting a reply that is still being saved never calls the server', async () => {
    const { ipc, result } = await seed('in-flight.md');
    ipc.reply.mockReturnValueOnce(new Promise(() => {}));
    act(() => { result.current.addReply('c-1', 'user', 'still in flight'); });
    const local = replyIds(result)[0];
    act(() => { result.current.editReply('c-1', local, 'edited while in flight'); });
    expect(result.current.comments[0].replies[0].text).toBe('edited while in flight');
    act(() => { result.current.deleteReply('c-1', local); });
    expect(result.current.comments[0].replies).toHaveLength(0);
    expect(ipc.editReply).not.toHaveBeenCalled();
    expect(ipc.deleteReply).not.toHaveBeenCalled();
  });
});

// ---- The cards a person clicks ---------------------------------------------------------------------------------

const noop = () => {};
const base = (o: Partial<DocComment> = {}): DocComment => ({
  id: 'c-1', path: 'notes.md', quote: 'the quick brown fox', sourceLabel: 'notes.md', text: 'A note about this passage.', author: 'user',
  createdAt: Date.now(), replies: [], resolved: false, resolvedBy: null, resolvedAt: null, ...o,
});
const byLabel = (re: RegExp) => screen.queryByLabelText(re);
const button = (name: string | RegExp) => screen.queryByRole('button', { name });
const editBox = () => screen.getByPlaceholderText(/edit/i) as HTMLTextAreaElement;
const resolveToggle = () => queryByHint(document.body, /resolve this comment/i);

/** The code-file rail's wiring, minus the editor: the real store feeding the real card. */
function Panel({ path, root }: { path: string; root: string }) {
  const h = useDocComments(path, root);
  return (
    <div>
      {h.comments.map((c) => (
        <CommentCard
          key={c.id} comment={c} onTextChange={(t) => h.setCommentText(c.id, t)} onCommit={() => h.commitDraft(c.id)}
          onReply={(t) => h.addReply(c.id, 'user', t)} onResolve={() => h.resolveComment(c.id, 'user')} onReopen={() => h.reopenComment(c.id)}
          onDelete={() => h.removeComment(c.id)} onEditText={(t) => h.editComment(c.id, t)} onDeleteComment={() => h.deleteComment(c.id)}
          onEditReply={(rid, t) => h.editReply(c.id, rid, t)} onDeleteReply={(rid) => h.deleteReply(c.id, rid)}
        />
      ))}
    </div>
  );
}
async function mountPanel(comments: any[]) {
  const fake = installIpc();
  listOnce(fake.ipc, ...comments);
  render(<Panel path="notes.md" root="/proj" />);
  await screen.findByText(comments[0].text);
  return fake;
}
const withReplies = (text = 'Original note.') => rec('c-1', 'notes.md', { text, replies: [reply('r-1', 'first reply'), reply('r-2', 'second reply', 'assistant', 3)] });

describe('editing and deleting from the card', () => {
  it('Edit opens a box with the current text and hides the other controls; Escape, Cancel and the pill all leave without saving; Enter saves the trimmed text', async () => {
    const { ipc } = await mountPanel([withReplies()]);
    expect(button(/^save$/i)).toBeNull();
    for (const leave of [
      (box: HTMLElement) => fireEvent.keyDown(box, { key: 'Escape' }),
      () => fireEvent.click(button(/^cancel$/i)!),
      () => fireEvent.click(screen.getByLabelText(/cancel editing/i)),
    ]) {
      fireEvent.click(screen.getByLabelText(/edit comment/i));
      const box = editBox();
      expect(box.value).toBe('Original note.');
      // While editing: no Delete/Resolve/reply box for the comment; its replies' own icons stay.
      expect(byLabel(/delete comment/i)).toBeNull();
      expect(resolveToggle()).toBeNull();
      expect(screen.queryByPlaceholderText(/reply/i)).toBeNull();
      box.focus();
      for (const ch of 'abc') fireEvent.change(box, { target: { value: box.value + ch } });
      expect(editBox()).toBe(box); // typing never unmounts the box (focus-safety)
      expect(document.activeElement).toBe(box);
      leave(box);
      expect(screen.queryByPlaceholderText(/edit/i)).toBeNull();
      expect(screen.getByText('Original note.')).toBeTruthy();
      expect(screen.getByLabelText(/delete comment/i)).toBeTruthy(); // controls are back
      expect(resolveToggle()).not.toBeNull();
    }
    expect(ipc.edit).not.toHaveBeenCalled();

    fireEvent.click(screen.getByLabelText(/edit comment/i));
    fireEvent.change(editBox(), { target: { value: '  A better note.  ' } });
    fireEvent.keyDown(editBox(), { key: 'Enter' });
    await waitFor(() => expect(ipc.edit).toHaveBeenCalledWith('notes.md', 'c-1', 'A better note.', '/proj'));
    expect(screen.getByText('A better note.')).toBeTruthy();
    expect(screen.queryByPlaceholderText(/edit/i)).toBeNull();
  });

  it('editing one reply changes only that reply, hides only its own Delete and the thread reply box', async () => {
    const { ipc } = await mountPanel([withReplies()]);
    const edits = screen.getAllByLabelText(/edit reply/i);
    expect(edits).toHaveLength(2);
    fireEvent.click(edits[0]);
    expect(editBox().value).toBe('first reply');
    expect(screen.getAllByLabelText(/edit reply/i)).toHaveLength(1);
    expect(screen.getAllByLabelText(/delete reply/i)).toHaveLength(1);
    expect(screen.queryByPlaceholderText(/^reply/i)).toBeNull();
    expect(screen.getByLabelText(/edit comment/i)).toBeTruthy(); // the comment's own row is untouched
    expect(resolveToggle()).not.toBeNull();
    fireEvent.change(editBox(), { target: { value: 'edited first reply' } });
    fireEvent.keyDown(editBox(), { key: 'Enter' });
    await waitFor(() => expect(ipc.editReply).toHaveBeenCalledWith('notes.md', 'c-1', 'r-1', 'edited first reply', '/proj'));
    expect(screen.getByText('second reply')).toBeTruthy();
    expect(screen.getByText('Original note.')).toBeTruthy();
  });

  it('emptying the box swaps Save for Delete and Enter opens the same confirm; confirming removes the thread, and a refusal brings it back with Try again', async () => {
    const { ipc } = await mountPanel([withReplies()]);
    fireEvent.click(screen.getByLabelText(/edit comment/i));
    expect(button(/^save$/i)).not.toBeNull();
    expect(button(/^delete$/i)).toBeNull();
    fireEvent.change(editBox(), { target: { value: '   ' } }); // whitespace counts as empty
    expect(button(/^save$/i)).toBeNull();
    expect(button(/^delete$/i)).not.toBeNull();
    fireEvent.change(editBox(), { target: { value: 'back again' } });
    expect(button(/^save$/i)).not.toBeNull();
    expect(button(/^delete$/i)).toBeNull();

    // The box's own Delete button opens the confirm (nothing is deleted yet); backing out keeps the comment.
    fireEvent.change(editBox(), { target: { value: '' } });
    fireEvent.click(button(/^delete$/i)!);
    expect(screen.queryByPlaceholderText(/edit/i)).toBeNull();
    expect(ipc.delete).not.toHaveBeenCalled();
    fireEvent.click(button(/^cancel$/i)!);
    expect(screen.getByText('Original note.')).toBeTruthy();

    fireEvent.click(screen.getByLabelText(/edit comment/i));
    fireEvent.change(editBox(), { target: { value: '' } });
    fireEvent.keyDown(editBox(), { key: 'Enter' }); // not a silent empty save
    expect(ipc.edit).not.toHaveBeenCalled();
    expect(screen.queryByPlaceholderText(/edit/i)).toBeNull();
    ipc.delete.mockResolvedValueOnce({ ok: false, error: 'lock-timeout' });
    fireEvent.click(button(/^delete$/i)!);
    await waitFor(() => expect(screen.queryByText('Original note.')).toBeNull());
    expect(ipc.delete).toHaveBeenCalledWith('notes.md', 'c-1', '/proj');
    fireEvent.click(await screen.findByRole('button', { name: /try again/i }));
    await waitFor(() => expect(ipc.delete).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText('Original note.')).toBeNull());
  });

  it('the Delete icon asks first: Cancel keeps everything, confirming deletes the comment, and a reply has its own confirm that deletes only that reply', async () => {
    const { ipc } = await mountPanel([withReplies()]);
    fireEvent.click(screen.getByLabelText(/delete comment/i));
    // The confirm tells a person a whole thread (two replies) is going: it carries the count.
    expect(button(/^delete$/i)!.parentElement!.parentElement!.textContent).toMatch(/\b2\b/);
    fireEvent.click(button(/^cancel$/i)!);
    expect(button(/^delete$/i)).toBeNull();
    expect(ipc.delete).not.toHaveBeenCalled();

    fireEvent.click(screen.getAllByLabelText(/delete reply/i)[1]);
    fireEvent.click(button(/^delete$/i)!);
    await waitFor(() => expect(ipc.deleteReply).toHaveBeenCalledWith('notes.md', 'c-1', 'r-2', '/proj'));
    expect(screen.queryByText('second reply')).toBeNull();
    expect(screen.getByText('first reply')).toBeTruthy();
    expect(ipc.delete).not.toHaveBeenCalled();

    fireEvent.click(screen.getByLabelText(/delete comment/i));
    fireEvent.click(button(/^delete$/i)!);
    await waitFor(() => expect(ipc.delete).toHaveBeenCalledTimes(1));
  });

  it('the confirm for a comment with no replies names no count, and confirming deletes it', async () => {
    const { ipc } = await mountPanel([rec('c-1', 'notes.md', { text: 'Lonely note.' })]);
    fireEvent.click(screen.getByLabelText(/delete comment/i));
    expect(button(/^delete$/i)!.parentElement!.parentElement!.textContent).not.toMatch(/\d/);
    fireEvent.click(button(/^delete$/i)!);
    await waitFor(() => expect(ipc.delete).toHaveBeenCalledWith('notes.md', 'c-1', '/proj'));
  });

  it('a refresh with the same comment keeps the very same Edit and Resolve buttons (no flicker mid-hover)', () => {
    const c1 = base();
    const wire = (c: DocComment) => <CommentCard comment={c} onTextChange={noop} onReply={noop} onResolve={noop} onReopen={noop} onDelete={noop} onEditText={noop} onDeleteComment={noop} />;
    const { rerender } = render(wire(c1));
    const edit = screen.getByLabelText(/edit comment/i);
    const resolve = getByHint(document.body, /resolve this comment/i);
    rerender(wire({ ...c1 }));
    expect(screen.getByLabelText(/edit comment/i)).toBe(edit);
    expect(getByHint(document.body, /resolve this comment/i)).toBe(resolve);
  });
});

describe('the full comment card walks every state', () => {
  const wire = (c: DocComment, extra: object = {}) => render(
    <CommentCard comment={c} onTextChange={noop} onReply={noop} onResolve={noop} onReopen={noop} onDelete={noop}
      onEditText={noop} onDeleteComment={noop} onEditReply={noop} onDeleteReply={noop} {...extra} />,
  );
  const replyBox = () => screen.queryByPlaceholderText(/^reply/i);
  const confirmUp = () => button(/^delete$/i) !== null;

  it('the reply box is on screen only when nothing is being edited or confirmed, and is back after each state', () => {
    wire(base({ text: 'Original.', replies: [reply('r-1', 'a reply')] }));
    expect(replyBox()).not.toBeNull();
    expect(confirmUp()).toBe(false);

    fireEvent.click(screen.getByLabelText(/^delete comment$/i)); // asks first, hides the box
    expect(confirmUp()).toBe(true);
    expect(replyBox()).toBeNull();
    fireEvent.click(screen.getByLabelText(/edit comment/i)); // Edit replaces the confirm, never both
    expect(confirmUp()).toBe(false);
    expect(editBox().value).toBe('Original.');
    expect(replyBox()).toBeNull();
    fireEvent.change(editBox(), { target: { value: '' } });
    fireEvent.click(button(/^delete$/i)!); // the box's own Delete: confirm up, editor gone
    expect(screen.queryByPlaceholderText(/edit/i)).toBeNull();
    expect(confirmUp()).toBe(true);
    expect(replyBox()).toBeNull();
    fireEvent.click(button(/^cancel$/i)!);
    expect(confirmUp()).toBe(false);
    expect(replyBox()).not.toBeNull();
    expect(screen.getByText('Original.')).toBeTruthy();

    fireEvent.click(screen.getByLabelText(/edit comment/i)); // editing the comment, then leaving
    expect(replyBox()).toBeNull();
    fireEvent.click(screen.getByLabelText(/cancel editing/i));
    expect(replyBox()).not.toBeNull();

    fireEvent.click(screen.getByLabelText(/edit reply/i)); // editing a reply
    expect(replyBox()).toBeNull();
    fireEvent.change(editBox(), { target: { value: '' } });
    fireEvent.click(button(/^delete$/i)!); // that reply's confirm: editor gone, its own icons hidden
    expect(screen.queryByPlaceholderText(/edit/i)).toBeNull();
    expect(confirmUp()).toBe(true);
    expect(byLabel(/edit reply/i)).toBeNull();
    expect(byLabel(/delete reply/i)).toBeNull();
    fireEvent.click(button(/^cancel$/i)!);
    expect(confirmUp()).toBe(false);
    expect(byLabel(/edit reply/i)).not.toBeNull();
    expect(replyBox()).not.toBeNull();

    fireEvent.click(screen.getByLabelText(/delete reply/i)); // the reply's Delete icon asks first; Edit swaps it for the editor
    expect(confirmUp()).toBe(true);
    fireEvent.click(button(/^cancel$/i)!);
    fireEvent.click(screen.getByLabelText(/edit reply/i));
    expect(editBox().value).toBe('a reply');
    fireEvent.click(screen.getByLabelText(/cancel editing/i));
    expect(replyBox()).not.toBeNull();
  });

  it('an unsaved draft has no reply box; a resolved comment also has none but keeps its replies readable', () => {
    wire(base({ text: '' }));
    expect(replyBox()).toBeNull();
    cleanup();
    wire(base({ resolved: true, resolvedBy: 'user', resolvedAt: Date.now(), replies: [reply('r-1', 'kept reply')] }));
    expect(replyBox()).toBeNull();
    expect(screen.getByText('kept reply')).toBeTruthy();
    // Its Edit/Delete work too: the edit box replaces the text, the pill leaves again.
    fireEvent.click(screen.getByLabelText(/edit comment/i));
    expect(editBox()).toBeTruthy();
    fireEvent.click(screen.getByLabelText(/cancel editing/i));
    fireEvent.click(screen.getByLabelText(/^delete comment$/i));
    expect(confirmUp()).toBe(true);
  });
});

describe('which cards offer Edit and Delete', () => {
  const full = { onEditText: noop, onDeleteComment: noop, onEditReply: noop, onDeleteReply: noop };
  const card = (c: DocComment, extra: object = {}) =>
    render(<CommentCard comment={c} onTextChange={noop} onReply={noop} onResolve={noop} onReopen={noop} onDelete={noop} {...extra} />);

  it.each([
    ['handlers are not wired', base({ replies: [reply('r-1', 'a reply')] }), {}, false],
    ['it is an unsaved draft', base({ text: '' }), full, false],
    ['it is wired and saved', base({ replies: [reply('r-1', 'a reply')] }), full, true],
    ['it is resolved', base({ resolved: true, resolvedBy: 'user', resolvedAt: Date.now() }), full, true],
  ])('when %s', (_n, comment, extra, shown) => {
    card(comment, extra);
    expect(!!byLabel(/edit comment/i)).toBe(shown);
    expect(!!byLabel(/delete comment/i)).toBe(shown);
    expect(!!byLabel(/edit reply/i)).toBe(shown && comment.replies.length > 0);
  });
});

describe('the hover card reuses the same Edit and Delete', () => {
  const bounds = document.createElement('div'); // a real element: the placement maths calls .closest() on it
  const hover = (c: DocComment, extra: object = {}) => render(
    <HighlightHoverCard
      comment={c} anchorRect={new DOMRect(0, 0, 10, 10)} boundsEl={bounds} onPointerEnter={noop} onPointerLeave={noop}
      onEngagedChange={noop} onReply={noop} onResolve={noop} onReopen={noop} {...extra}
    />,
  );

  it('walks every state of the hover card: the reply box is on screen only when nothing is being edited or confirmed, and comes back after each', () => {
    const onDeleteComment = vi.fn(); const onDeleteReply = vi.fn();
    hover(base({ text: 'Original.', replies: [reply('r-1', 'a reply')] }), { onEditText: noop, onDeleteComment, onEditReply: noop, onDeleteReply });
    const replyBox = () => screen.queryByPlaceholderText(/^reply/i);
    const confirmUp = () => button(/^delete$/i) !== null;
    expect(replyBox()).not.toBeNull();
    expect(confirmUp()).toBe(false);

    // The Delete icon asks first (nothing deleted), hides the reply box; Cancel brings it back.
    fireEvent.click(screen.getByLabelText(/^delete comment$/i));
    expect(confirmUp()).toBe(true);
    expect(replyBox()).toBeNull();
    expect(onDeleteComment).not.toHaveBeenCalled();
    fireEvent.click(button(/^cancel$/i)!);
    expect(confirmUp()).toBe(false);
    expect(replyBox()).not.toBeNull();

    // Choosing Edit while the confirm is up replaces the confirm with the editor, never both.
    fireEvent.click(screen.getByLabelText(/^delete comment$/i));
    fireEvent.click(screen.getByLabelText(/edit comment/i));
    expect(confirmUp()).toBe(false);
    expect(editBox().value).toBe('Original.');
    fireEvent.click(screen.getByLabelText(/cancel editing/i));

    // Editing the comment hides it; the box's own Delete swaps the editor for the confirm (box gone, reply box still hidden).
    fireEvent.click(screen.getByLabelText(/edit comment/i));
    expect(replyBox()).toBeNull();
    fireEvent.change(editBox(), { target: { value: '' } });
    fireEvent.click(button(/^delete$/i)!);
    expect(screen.queryByPlaceholderText(/edit/i)).toBeNull();
    expect(confirmUp()).toBe(true);
    expect(replyBox()).toBeNull();
    fireEvent.click(button(/^cancel$/i)!);
    expect(replyBox()).not.toBeNull();
    expect(screen.getByText('Original.')).toBeTruthy();

    // Editing a reply hides it too; the reply's box Delete swaps to that reply's confirm, hiding that reply's own icons.
    fireEvent.click(screen.getByLabelText(/edit reply/i));
    expect(replyBox()).toBeNull();
    fireEvent.change(editBox(), { target: { value: '' } });
    fireEvent.click(button(/^delete$/i)!);
    expect(screen.queryByPlaceholderText(/edit/i)).toBeNull();
    expect(confirmUp()).toBe(true);
    expect(byLabel(/edit reply/i)).toBeNull();
    expect(byLabel(/delete reply/i)).toBeNull();
    fireEvent.click(button(/^cancel$/i)!);
    expect(confirmUp()).toBe(false);
    expect(byLabel(/edit reply/i)).not.toBeNull();
    expect(replyBox()).not.toBeNull();
    expect(onDeleteReply).not.toHaveBeenCalled();
  });

  it('shows nothing extra unwired; wired, Edit saves, an emptied box swaps to Delete and confirms, a reply is scoped to itself, and editing hides the rest', () => {
    hover(base());
    expect(byLabel(/edit comment/i)).toBeNull();
    expect(byLabel(/delete comment/i)).toBeNull();
    cleanup();

    const onEditText = vi.fn(); const onDeleteComment = vi.fn(); const onDeleteReply = vi.fn(); const onEditReply = vi.fn();
    hover(base({ text: 'Original.', replies: [reply('r-1', 'a reply')] }), { onEditText, onDeleteComment, onEditReply, onDeleteReply });
    fireEvent.click(screen.getByLabelText(/edit comment/i));
    expect(byLabel(/^delete comment$/i)).toBeNull();
    expect(resolveToggle()).toBeNull();
    expect(screen.queryByPlaceholderText(/reply/i)).toBeNull();
    fireEvent.click(screen.getByLabelText(/cancel editing/i));
    expect(onEditText).not.toHaveBeenCalled();
    expect(resolveToggle()).not.toBeNull();

    fireEvent.click(screen.getByLabelText(/edit comment/i));
    fireEvent.change(editBox(), { target: { value: '  Updated.  ' } });
    fireEvent.click(button(/^save$/i)!);
    expect(onEditText).toHaveBeenCalledWith('Updated.');

    fireEvent.click(screen.getByLabelText(/edit comment/i));
    fireEvent.change(editBox(), { target: { value: '' } });
    expect(button(/^save$/i)).toBeNull();
    fireEvent.keyDown(editBox(), { key: 'Enter' });
    fireEvent.click(button(/^delete$/i)!);
    expect(onDeleteComment).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByLabelText(/edit reply/i));
    expect(byLabel(/delete reply/i)).toBeNull();
    expect(screen.getByLabelText(/edit comment/i)).toBeTruthy();
    fireEvent.click(screen.getByLabelText(/cancel editing/i));
    fireEvent.click(screen.getByLabelText(/delete reply/i));
    fireEvent.click(button(/^delete$/i)!);
    expect(onDeleteReply).toHaveBeenCalledWith('r-1');
    expect(onDeleteComment).toHaveBeenCalledTimes(1);
  });
});
