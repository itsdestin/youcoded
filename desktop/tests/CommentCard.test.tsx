// @vitest-environment jsdom
// What CommentCard does with `DocComment.status`. How status is computed is pinned in
// use-quote-marks.test.tsx and use-code-comment-anchors.test.tsx.
import '@testing-library/jest-dom/vitest';
import { useState } from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, screen, fireEvent } from '@testing-library/react';
import { CommentCard } from '../src/renderer/components/comments/CommentCard';
import type { DocComment } from '../src/renderer/state/doc-comments-store';
import { getByHint } from './helpers/hint-queries';

afterEach(cleanup);

function baseComment(overrides: Partial<DocComment> = {}): DocComment {
  return {
    id: 'c-1',
    path: 'notes.md',
    quote: 'the quick brown fox',
    sourceLabel: 'notes.md',
    text: 'A note about this passage.',
    author: 'user',
    createdAt: Date.now(),
    replies: [],
    resolved: false,
    resolvedBy: null,
    resolvedAt: null,
    ...overrides,
  };
}

const noop = () => {};
function renderCard(comment: DocComment) {
  return render(
    <CommentCard
      comment={comment}
      onTextChange={noop}
      onReply={noop}
      onResolve={noop}
      onReopen={noop}
      onDelete={noop}
    />,
  );
}

describe('CommentCard — a comment whose saved text/cell can no longer be found', () => {
  it('shows nothing extra when a comment is anchored', () => {
    renderCard(baseComment({ status: 'anchored' }));
    expect(screen.queryByText(/no longer found/i)).toBeNull();
    expect(screen.queryByText(/no longer exists/i)).toBeNull();
  });

  it('shows nothing extra when status is not yet known (undefined)', () => {
    renderCard(baseComment({ status: undefined }));
    expect(screen.queryByText(/no longer found/i)).toBeNull();
  });

  // The notes carry data-detached-note / data-unchecked-note, so presence is checked without pinning wording.
  const detachedNote = (c: HTMLElement) => c.querySelector('[data-detached-note]');

  it('a detached text comment shows a note quoting the saved words', () => {
    const { container } = renderCard(baseComment({ status: 'detached', quote: 'the quick brown fox' }));
    expect(detachedNote(container)).not.toBeNull();
    expect(detachedNote(container)!.textContent).toContain('the quick brown fox');
  });

  it('never invents a cause — the note names only what is actually known', () => {
    const { container } = renderCard(baseComment({ status: 'detached' }));
    // error-message-standards.md: never a guessed reason ("was deleted", "moved", "renamed", …).
    expect(detachedNote(container)!.textContent).not.toMatch(/delet|remov|rename|moved/i);
  });

  it('truncates a long saved quote rather than dumping the whole passage', () => {
    const long = 'word '.repeat(40).trim(); // well past the 60-char truncation point
    const { container } = renderCard(baseComment({ status: 'detached', quote: long }));
    const text = detachedNote(container)!.textContent!;
    expect(text.length).toBeLessThan(long.length);
    expect(text).toContain('…');
  });

  it('a detached spreadsheet cell comment gets a different note than a text comment, and does not quote the cell value', () => {
    const text = renderCard(baseComment({ status: 'detached', quote: '42' })).container;
    const textNote = detachedNote(text)!.textContent;
    cleanup();
    const { container } = renderCard(baseComment({ status: 'detached', cell: 'Z99', sheet: 'Q3', quote: '42' }));
    const cellNote = detachedNote(container)!.textContent!;
    expect(cellNote).not.toBe(textNote);
    // The cell's old value isn't quoted the way text is — "Z99"/"Q3" are shown by the card's own cell line.
    expect(cellNote).not.toContain('42');
  });

  it('a RESOLVED detached comment still shows the note, and stays repliable/resolvable (R6)', () => {
    const { container } = renderCard(baseComment({
      status: 'detached', resolved: true, resolvedBy: 'user', resolvedAt: Date.now(),
    }));
    expect(detachedNote(container)).not.toBeNull();
    // Collapsed-resolved cards still render the reopen toggle (CompleteToggle) —
    // nothing about being detached removes the way back.
    expect(getByHint(document.body, /reopen/i)).toBeTruthy();
  });

  it('an open detached comment still offers a reply field (R6: nothing silently lost)', () => {
    renderCard(baseComment({ status: 'detached' }));
    expect(screen.getByPlaceholderText(/reply/i)).toBeTruthy();
  });

  it('a still-empty draft never shows the detached note, even if status were somehow set', () => {
    // A draft never gets a status, but must not show "text no longer found" if it did.
    renderCard(baseComment({ status: 'detached', text: '', replies: [] }));
    expect(screen.queryByText(/no longer found/i)).toBeNull();
  });
});

// A resolved thread keeps full text and every reply visible (muted), with no reply box.
describe('CommentCard — a resolved comment with replies (Docs-style resolved thread)', () => {
  it('shows the full comment text and every reply, still reads "Resolved by …", and offers no reply box', () => {
    renderCard(baseComment({
      text: 'This whole paragraph needs a rewrite for clarity and tone.',
      resolved: true,
      resolvedBy: 'user',
      resolvedAt: Date.now(),
      replies: [
        { id: 'r-1', author: 'assistant', createdAt: Date.now(), text: 'Agreed — I tightened the second sentence.' },
        { id: 'r-2', author: 'user', createdAt: Date.now(), text: 'Looks good, thanks.' },
      ],
    }));
    expect(screen.getByText(/this whole paragraph needs a rewrite for clarity and tone\./i)).toBeTruthy();
    expect(screen.getByText(/agreed — i tightened the second sentence\./i)).toBeTruthy();
    expect(screen.getByText(/looks good, thanks\./i)).toBeTruthy();
    expect(screen.getByText(/resolved by/i)).toBeTruthy();
    expect(getByHint(document.body, /reopen/i)).toBeTruthy();
    expect(screen.queryByPlaceholderText(/reply/i)).toBeNull();
  });
});

// A file too large to check gets 'unchecked': 'detached' would falsely claim the text is gone.
describe('CommentCard — a comment in a file too large to check (status "unchecked")', () => {
  it('shows its own honest note, never the detached one, and never invents a cause', () => {
    const { container } = renderCard(baseComment({ status: 'unchecked' }));
    const note = container.querySelector('[data-unchecked-note]');
    expect(note).not.toBeNull();
    expect(container.querySelector('[data-detached-note]')).toBeNull();
    expect(note!.textContent).not.toMatch(/delet|remov|rename|moved/i);
  });

  it('a RESOLVED unchecked comment still shows the note and stays reopenable (R6)', () => {
    const { container } = renderCard(baseComment({ status: 'unchecked', resolved: true, resolvedBy: 'user', resolvedAt: Date.now() }));
    expect(container.querySelector('[data-unchecked-note]')).not.toBeNull();
    expect(getByHint(document.body, /reopen/i)).toBeTruthy();
  });

  it('a still-empty draft never shows the unchecked note either', () => {
    renderCard(baseComment({ status: 'unchecked', text: '', replies: [] }));
    expect(screen.queryByText(/too large/i)).toBeNull();
  });
});

// The draft box must not turn into a <p> on the first keystroke (deriving "is draft" from the live text
// did, and lost focus). The harnesses republish a new `comment` object per keystroke, as the margin and
// rail do.
describe('CommentCard — typing into a fresh draft never loses the box (focus-steal regression)', () => {
  // A stand-in for CommentsMargin/CodeCommentsRail: owns `comment` in state
  // and republishes a NEW object on every keystroke, the same shape
  // doc-comments-store.ts's `updateComment` produces.
  type Push = (updater: (c: DocComment) => DocComment) => void;
  function DraftHarness({ onExternalPush }: { onExternalPush?: (push: Push) => void }) {
    const [comment, setComment] = useState<DocComment>(baseComment({ id: 'c-draft', text: '', replies: [] }));
    onExternalPush?.((updater) => setComment((c) => updater(c)));
    return (
      <CommentCard
        comment={comment}
        autoFocus
        onTextChange={(t) => setComment((c) => ({ ...c, text: t }))}
        onReply={noop}
        onResolve={noop}
        onReopen={noop}
        onDelete={noop}
      />
    );
  }

  it('typing several characters keeps the SAME textarea mounted and focused, with every character kept', () => {
    render(<DraftHarness />);
    const box = screen.getByPlaceholderText(/add a comment…/i) as HTMLTextAreaElement;
    box.focus();
    expect(document.activeElement).toBe(box);

    // Type one character at a time — a naive re-render that swaps element
    // types on the first non-empty value would unmount `box` right here.
    for (const ch of 'hello') {
      fireEvent.change(box, { target: { value: box.value + ch } });
    }

    // Still the exact same box, in the document, still focused, with the
    // full word intact — none of that survives the old unmount-on-first-char
    // bug (queryByPlaceholderText would return null after the first change).
    expect(screen.getByPlaceholderText(/add a comment…/i)).toBe(box);
    expect(document.body.contains(box)).toBe(true);
    expect(document.activeElement).toBe(box);
    expect(box.value).toBe('hello');
  });

  it('a store push mid-typing (same id, fresh object reference — a docComments:changed echo or re-anchor pass) does not steal focus either', () => {
    let push!: Push;
    render(<DraftHarness onExternalPush={(p) => { push = p; }} />);
    const box = screen.getByPlaceholderText(/add a comment…/i) as HTMLTextAreaElement;
    box.focus();

    fireEvent.change(box, { target: { value: 'wo' } });
    // Simulate mergeServerComments()'s fromPersisted(): a BRAND NEW DocComment
    // object, same id and content, as a `docComments:changed` refresh or an
    // anchoring pass would hand this card.
    push((c) => ({ ...c, text: c.text }));

    expect(screen.getByPlaceholderText(/add a comment…/i)).toBe(box);
    expect(document.activeElement).toBe(box);

    fireEvent.change(box, { target: { value: 'world' } });
    expect(box.value).toBe('world');
    expect(document.activeElement).toBe(box);
  });

  it('blurring with real text hands off to the normal display + reply layout', () => {
    render(<DraftHarness />);
    const box = screen.getByPlaceholderText(/add a comment…/i) as HTMLTextAreaElement;
    box.focus();
    fireEvent.change(box, { target: { value: 'done' } });
    fireEvent.blur(box);
    expect(screen.queryByPlaceholderText(/add a comment…/i)).toBeNull();
    expect(screen.getByText('done')).toBeTruthy();
    expect(screen.getByPlaceholderText(/reply/i)).toBeTruthy();
  });

  it('blurring while still empty stays a draft (nothing to post yet)', () => {
    render(<DraftHarness />);
    const box = screen.getByPlaceholderText(/add a comment…/i) as HTMLTextAreaElement;
    box.focus();
    fireEvent.blur(box);
    expect(screen.getByPlaceholderText(/add a comment…/i)).toBe(box);
  });
});

// A draft sends with the in-field round arrow; there is no Delete row, so Escape or blur-while-empty drop it.
describe("CommentCard — a draft's send control (no bottom Delete button)", () => {
  // `editingDraft` initialises true only for an empty comment, so the harness starts empty and types.
  function DraftBox({ onDelete, onCommit }: { onDelete: () => void; onCommit: () => void }) {
    const [comment, setComment] = useState<DocComment>(baseComment({ id: 'c-draft-2', text: '', replies: [] }));
    return (
      <CommentCard
        comment={comment}
        onTextChange={(t) => setComment((c) => ({ ...c, text: t }))}
        onReply={noop}
        onResolve={noop}
        onReopen={noop}
        onDelete={onDelete}
        onCommit={onCommit}
      />
    );
  }

  function renderDraft() {
    const onDelete = vi.fn();
    const onCommit = vi.fn();
    const utils = render(<DraftBox onDelete={onDelete} onCommit={onCommit} />);
    return { ...utils, onDelete, onCommit };
  }

  it('renders no bottom "Delete" button for a draft', () => {
    renderDraft();
    expect(screen.queryByRole('button', { name: 'Delete' })).toBeNull();
  });

  it('renders a "Post comment" arrow button instead, disabled while the draft is empty', () => {
    renderDraft();
    expect(screen.getByRole('button', { name: /post comment/i })).toBeDisabled();
  });

  it('typing enables the arrow; clicking it posts, same as a blur commit', () => {
    const { onCommit } = renderDraft();
    fireEvent.change(screen.getByPlaceholderText(/add a comment…/i), { target: { value: 'a real note' } });
    const post = screen.getByRole('button', { name: /post comment/i });
    expect(post).not.toBeDisabled();
    fireEvent.click(post);
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(screen.getByText('a real note')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /post comment/i })).toBeNull();
  });

  it('Enter posts a non-empty draft, matching ReplyField', () => {
    const { onCommit } = renderDraft();
    const box = screen.getByPlaceholderText(/add a comment…/i);
    fireEvent.change(box, { target: { value: 'typed before Enter' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(onCommit).toHaveBeenCalledTimes(1);
  });

  it('Escape discards an empty draft (calls onDelete) — the replacement for the removed Delete button', () => {
    const { onDelete } = renderDraft();
    fireEvent.keyDown(screen.getByPlaceholderText(/add a comment…/i), { key: 'Escape' });
    expect(onDelete).toHaveBeenCalledTimes(1);
  });

  it('Escape on a non-empty draft does NOT discard it — only an empty draft is droppable this way', () => {
    const { onDelete } = renderDraft();
    const box = screen.getByPlaceholderText(/add a comment…/i);
    fireEvent.change(box, { target: { value: 'do not lose this' } });
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(onDelete).not.toHaveBeenCalled();
    expect(screen.getByPlaceholderText(/add a comment…/i)).toBeTruthy();
  });

  it('blurring an empty draft discards it — click-away can no longer leave a stuck empty card', () => {
    const { onDelete } = renderDraft();
    fireEvent.blur(screen.getByPlaceholderText(/add a comment…/i));
    expect(onDelete).toHaveBeenCalledTimes(1);
  });
});

describe('CommentCard — hovering a comment or reply time shows its full date and time', () => {
  const COMMENT_AT = new Date(2026, 10, 9, 14, 34).getTime();
  const REPLY_AT = new Date(2026, 10, 10, 9, 5).getTime();
  const full = (ms: number) => new Date(ms).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
  const withReply = (resolved: boolean) => baseComment({
    createdAt: COMMENT_AT, resolved,
    replies: [{ id: 'r-1', author: 'user', text: 'A reply.', createdAt: REPLY_AT }],
  });

  for (const resolved of [false, true]) {
    it(`the ${resolved ? 'resolved' : 'open'} comment's time and its reply's time each carry their own full date and time`, () => {
      const { container } = renderCard(withReply(resolved));
      // Tooltip leaves its words on the control as data-hint (Tooltip.tsx), so the hint is readable without a hover.
      const hints = [...container.querySelectorAll('[data-hint]')].map((el) => [el.textContent, el.getAttribute('data-hint')]);
      expect(hints).toContainEqual([expect.stringMatching(/ago|\//), full(COMMENT_AT)]);
      expect(hints).toContainEqual([expect.stringMatching(/ago|\//), full(REPLY_AT)]);
      expect(full(COMMENT_AT)).toContain('2026');
    });
  }

  it('a comment with no usable time shows no hint rather than "Invalid Date"', () => {
    const { container } = renderCard(baseComment({ createdAt: NaN }));
    expect(container.innerHTML).not.toContain('Invalid Date');
    expect(container.querySelector('[data-hint=""]')).toBeNull();
  });
});
