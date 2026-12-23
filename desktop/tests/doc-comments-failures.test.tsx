// @vitest-environment jsdom
// A comment that could not be saved must stay in front of the person, and comments that could not be
// loaded must never read as "No comments on this file yet".
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { __resetDocCommentsStoreForTest, addComment, useDocComments } from '../src/renderer/state/doc-comments-store';
import { NewCommentPopover } from '../src/renderer/components/comments/NewCommentPopover';
import { CommentsMargin } from '../src/renderer/components/comments/CommentsMargin';
import { CodeCommentsRail } from '../src/renderer/components/comments/CodeCommentsRail';

const ipc = {
  list: vi.fn(), add: vi.fn(), watch: vi.fn(async () => ({ ok: true })), unwatch: vi.fn(async () => ({ ok: true })),
  onChanged: vi.fn(() => () => {}),
};
const install = () => { (window as any).claude = { docComments: ipc }; };
afterEach(() => { cleanup(); __resetDocCommentsStoreForTest(); vi.resetAllMocks(); delete (window as any).claude; });

describe('a comment that fails to save', () => {
  it('is focused again, so its box comes back with the error', async () => {
    install();
    ipc.list.mockResolvedValue({ ok: true, comments: [] });
    ipc.add.mockResolvedValue({ ok: false, error: 'lock-timeout' });
    const { result } = renderHook(() => useDocComments('a.md', '/p'));
    let id = '';
    act(() => { id = addComment('a.md', 'words', 'a.md', { projectRoot: '/p' }); });
    act(() => result.current.setCommentText(id, 'note'));
    act(() => result.current.clearFocus()); // Post
    expect(result.current.focusId).toBeNull();
    await waitFor(() => expect(result.current.focusId).toBe(id));
    expect(result.current.comments[0].error?.message).toBe('Another change is being saved to this file right now.');
  });

  it('does not take focus from a newer draft', async () => {
    install();
    ipc.list.mockResolvedValue({ ok: true, comments: [] });
    let answer: (v: any) => void = () => {};
    ipc.add.mockImplementation(() => new Promise((r) => { answer = r; }));
    const { result } = renderHook(() => useDocComments('a.md', '/p'));
    let first = '', second = '';
    act(() => { first = addComment('a.md', 'one', 'a.md', { projectRoot: '/p' }); });
    act(() => result.current.setCommentText(first, 'note'));
    act(() => result.current.clearFocus());
    act(() => { second = addComment('a.md', 'two', 'a.md', { projectRoot: '/p' }); });
    await act(async () => { answer({ ok: false, error: 'lock-timeout' }); });
    expect(result.current.focusId).toBe(second);
  });

  it('keeps its box through a click elsewhere, offers Discard, and does not grab the keyboard', () => {
    const onDone = vi.fn();
    const onCancel = vi.fn();
    render(
      <NewCommentPopover
        comment={{ id: 'c', path: 'a.md', quote: 'q', sourceLabel: 'a.md', text: 'note', author: 'user', createdAt: 1, replies: [], resolved: false, resolvedBy: null, resolvedAt: null, error: { message: 'No.', onRetry: vi.fn() } }}
        getAnchor={() => new DOMRect(0, 0, 10, 10)} boundsEl={null} onTextChange={vi.fn()} onDone={onDone} onCancel={onCancel}
      />,
    );
    expect(document.activeElement).toBe(document.body);
    fireEvent.mouseDown(document.body);
    expect(onDone).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    expect(onCancel).toHaveBeenCalled();
  });
});

describe('comments that cannot be loaded', () => {
  const margin = () => <CommentsMargin containerRef={{ current: document.body }} path="a.md" projectRoot="/p" />;
  const rail = () => <CodeCommentsRail path="a.ts" projectRoot="/p" />;

  it.each([['text files', margin], ['code files', rail]])('say so in the panel for %s, with Try again', async (_name, panel) => {
    install();
    ipc.list.mockResolvedValue({ ok: false, error: 'sidecar-corrupt' });
    render(panel());
    expect((await screen.findByRole('alert')).textContent).toContain("This file's saved comments can't be read right now.");
    expect(screen.queryByText('No comments on this file yet.')).toBeNull();
    ipc.list.mockResolvedValue({ ok: true, comments: [] });
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByText('No comments on this file yet.');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('a failed request with no known code gets a general sentence', async () => {
    install();
    ipc.list.mockRejectedValue(new Error('boom'));
    const { result } = renderHook(() => useDocComments('a.md', '/p'));
    await waitFor(() => expect(result.current.loadError).toBe('This file’s comments couldn’t be loaded.'));
  });
});
