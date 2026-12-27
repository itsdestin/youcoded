// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import { GitReviewView } from './GitReviewView';
import type { GitFileReviewResult } from '../../../shared/git-types';

// Typed against the IPC result so `Partial<typeof review>` allows `uncommitted: null` below.
const review: GitFileReviewResult = {
  ok: true, isRepo: true, branch: 'master',
  uncommitted: {
    hunks: [{ oldStart: 142, oldLines: 1, newStart: 142, newLines: 2, lines: ['-old line', '+new line', '+added line'] }],
    counts: { added: 2, removed: 1 }, staged: false, untracked: false, inHead: true, binary: false, conflicted: false,
  },
  log: [
    // pathAtCommit differs from relPath so the "historical path" assertion means something; one count is
    // real and one null so the header test covers showing +/- and showing nothing.
    { sha: 'a'.repeat(40), shortSha: 'aaaaaaa', subject: 'fix: first', authorDate: '2026-07-22T10:00:00Z', pathAtCommit: 'old-name.ts', counts: { added: 3, removed: 1 } },
    { sha: 'b'.repeat(40), shortSha: 'bbbbbbb', subject: 'feat: second', authorDate: '2026-07-21T10:00:00Z', pathAtCommit: 'src/f.ts', counts: null },
  ],
  hasMore: false, stagedCount: 0, unmerged: [], mergeReady: false,
};

function mountWith(overrides: Partial<typeof review> = {}, props: Partial<React.ComponentProps<typeof GitReviewView>> = {}) {
  (window as any).claude = {
    git: {
      fileReview: vi.fn(async () => ({ ...review, ...overrides })),
      commitFileDiff: vi.fn(async () => ({ ok: true, hunks: [], binary: false })),
      stage: vi.fn(async () => ({ ok: true })),
      unstage: vi.fn(async () => ({ ok: true })),
      commit: vi.fn(async () => ({ ok: true })),
      onChanged: vi.fn(() => () => {}),
    },
  };
  render(
    <GitReviewView
      projectRoot="/proj" relPath="src/f.ts" fileName="f.ts"
      onBack={() => {}} onRequestDiscard={() => {}}
      {...props}
    />,
  );
  return (window as any).claude.git;
}

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('GitReviewView', () => {
  it('says a commit that was stopped took too long', async () => {
    const git = mountWith({ stagedCount: 1 });
    git.commit.mockResolvedValue({ ok: false, error: 'lint running', timedOut: true });
    await screen.findByText('Uncommitted changes');
    fireEvent.change(screen.getByPlaceholderText('Commit message'), { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Commit 1 staged file' }));
    expect(await screen.findByText(/The commit was still/)).toBeInTheDocument();
  });

  it('keeps Commit off while any file is in conflict, and names the files', async () => {
    mountWith({ stagedCount: 2, unmerged: ['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt'] });
    await screen.findByText('Uncommitted changes');
    fireEvent.change(screen.getByPlaceholderText('Commit message'), { target: { value: 'x' } });
    expect(screen.getByRole('button', { name: 'Commit 2 staged files' })).toBeDisabled();
    expect(screen.getByText('Commit is off until these conflicts are resolved and included: a.txt, b.txt, c.txt and 2 more.')).toBeInTheDocument();
  });

  it('offers the merge commit when nothing is left to include', async () => {
    const git = mountWith({ uncommitted: null, mergeReady: true });
    const button = await screen.findByRole('button', { name: 'Commit the merge' });
    fireEvent.change(screen.getByPlaceholderText('Commit message'), { target: { value: 'merge' } });
    fireEvent.click(button);
    await waitFor(() => expect(git.commit).toHaveBeenCalledWith('/proj', 'merge', 'src/f.ts'));
  });

  it('readOnly (a watched chat\'s copy) shows the changes and offers nothing that writes', async () => {
    mountWith({ stagedCount: 1 }, { readOnly: true });
    await waitFor(() => expect(screen.getByText('old line')).toBeInTheDocument());
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByRole('button', { name: /Revert changes|Commit \d/ })).toBeNull();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('renders sub-header title, branch chip, uncommitted card first and expanded', async () => {
    mountWith();
    await waitFor(() => expect(screen.getByText('Uncommitted changes')).toBeInTheDocument());
    expect(screen.getByText(/Reviewing changes for/)).toBeInTheDocument();
    expect(screen.getByText('master')).toBeInTheDocument();
    // expanded by default: its diff rows are visible
    expect(screen.getByText('-old line'.slice(1))).toBeInTheDocument(); // "old line" text cell
    // commit cards listed, collapsed
    expect(screen.getByText('fix: first')).toBeInTheDocument();
    expect(screen.getByText('feat: second')).toBeInTheDocument();
  });

  it('commit card header shows the same +/- counts as the uncommitted card; null counts show no count text', async () => {
    mountWith();
    // Scope to the specific commit card so the assertion isn't ambiguous
    // with the uncommitted card's own +2/−1 counts.
    const firstCard = (await waitFor(() => screen.getByText('fix: first'))).closest('button')!;
    expect(within(firstCard).getByText('+3')).toBeInTheDocument();
    expect(within(firstCard).getByText('−1')).toBeInTheDocument(); // U+2212 minus, same glyph as the uncommitted card
    // 'feat: second' has counts: null -> no +/- text for it at all
    const secondCard = screen.getByText('feat: second').closest('button')!;
    expect(within(secondCard).queryByText('+', { exact: false })).not.toBeInTheDocument();
  });

  it('the expanded diff sits in a height-capped scroll container, separate from the uncommitted card action row', async () => {
    mountWith();
    await waitFor(() => expect(screen.getByText('Uncommitted changes')).toBeInTheDocument());
    const diffText = screen.getByText('old line');
    const scrollContainer = diffText.closest('.overflow-y-auto');
    expect(scrollContainer).not.toBeNull();
    expect(scrollContainer?.className).toContain('scroll-box-cap');
    // The action row (staged checkbox) must NOT be inside that scroll cap.
    const actionRow = screen.getByText('Include in commit');
    expect(scrollContainer?.contains(actionRow)).toBe(false);
  });

  // A change with no lines to show has no line counts either: "+0 −0" said nothing had changed.
  it('shows no line counts for a change it cannot count', async () => {
    mountWith({ uncommitted: { ...review.uncommitted!, hunks: [], counts: { added: 0, removed: 0 }, binary: true }, log: [] });
    await waitFor(() => expect(screen.getByText('Uncommitted changes')).toBeInTheDocument());
    expect(screen.queryByText('+0')).not.toBeInTheDocument();
    expect(screen.queryByText('−0')).not.toBeInTheDocument();
  });

  it('no uncommitted card when the file is clean', async () => {
    mountWith({ uncommitted: null });
    await waitFor(() => expect(screen.getByText('fix: first')).toBeInTheDocument());
    expect(screen.queryByText('Uncommitted changes')).not.toBeInTheDocument();
  });

  it('no composer block when the file is clean (uncommitted is null)', async () => {
    mountWith({ uncommitted: null });
    await waitFor(() => expect(screen.getByText('fix: first')).toBeInTheDocument());
    // Entire composer should be hidden: no message textarea, no commit button
    expect(screen.queryByPlaceholderText('Commit message')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Commit/ })).not.toBeInTheDocument();
  });

  it('expanding a commit card lazily fetches its diff using the HISTORICAL path, not the current path', async () => {
    const git = mountWith();
    await waitFor(() => screen.getByText('fix: first'));
    fireEvent.click(screen.getByText('fix: first'));
    await waitFor(() =>
      expect(git.commitFileDiff).toHaveBeenCalledWith('/proj', 'a'.repeat(40), 'old-name.ts', undefined));
  });

  it('renders "Moved from" copy instead of the generic empty state for a renamedFrom commit with no content changes', async () => {
    const git = mountWith({
      log: [
        {
          sha: 'c'.repeat(40), shortSha: 'ccccccc', subject: 'chore: move file',
          authorDate: '2026-07-20T10:00:00Z', pathAtCommit: 'src/f.ts', renamedFrom: 'old-name.ts',
          counts: { added: 0, removed: 0 },
        },
      ],
    });
    await waitFor(() => screen.getByText('chore: move file'));
    fireEvent.click(screen.getByText('chore: move file'));
    await waitFor(() =>
      expect(git.commitFileDiff).toHaveBeenCalledWith('/proj', 'c'.repeat(40), 'src/f.ts', 'old-name.ts'));
    await waitFor(() =>
      expect(screen.getByText('Moved from “old-name.ts” — no content changes in this commit.')).toBeInTheDocument());
    expect(screen.queryByText(/no direct changes/i)).not.toBeInTheDocument();
  });

  it('Show more appears when hasMore and fetches the next page', async () => {
    const git = mountWith({ hasMore: true });
    await waitFor(() => screen.getByRole('button', { name: /Show more/ }));
    fireEvent.click(screen.getByRole('button', { name: /Show more/ }));
    await waitFor(() =>
      expect(git.fileReview).toHaveBeenCalledWith('/proj', 'src/f.ts', { logSkip: 2 }));
  });

  it('composer: disabled until a message exists AND stagedCount > 0', async () => {
    mountWith({ stagedCount: 0 });
    await waitFor(() => screen.getByText('Uncommitted changes'));
    const btn = screen.getByRole('button', { name: /Commit/ }) as HTMLButtonElement;
    expect(btn).toBeDisabled(); // no staged files
    fireEvent.change(screen.getByPlaceholderText('Commit message'), { target: { value: 'msg' } });
    expect(btn).toBeDisabled(); // still no staged files
  });

  it('composer: commit fires git.commit with the message and clears it', async () => {
    const git = mountWith({ stagedCount: 2 });
    await waitFor(() => screen.getByText('Uncommitted changes'));
    const area = screen.getByPlaceholderText('Commit message');
    fireEvent.change(area, { target: { value: 'feat: from drawer' } });
    const btn = screen.getByRole('button', { name: 'Commit 2 staged files' });
    expect(btn).toBeEnabled();
    fireEvent.click(btn);
    await waitFor(() => expect(git.commit).toHaveBeenCalledWith('/proj', 'feat: from drawer', 'src/f.ts'));
    await waitFor(() => expect((area as HTMLTextAreaElement).value).toBe(''));
  });

  it('staged checkbox row stages/unstages the file', async () => {
    const git = mountWith();
    await waitFor(() => screen.getByText('Include in commit'));
    fireEvent.click(screen.getByText('Include in commit'));
    await waitFor(() => expect(git.stage).toHaveBeenCalledWith('/proj', 'src/f.ts'));
  });

  // Untracked files get the Include in commit checkbox too (staging one is a plain `git add`).
  it('shows the Include in commit checkbox for an untracked file and stages it on click', async () => {
    const git = mountWith({
      uncommitted: {
        hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, lines: ['+new file'] }],
        counts: { added: 1, removed: 0 }, staged: false, untracked: true, inHead: false, binary: false, conflicted: false,
      },
    });
    await waitFor(() => screen.getByText('Uncommitted changes'));
    const checkbox = screen.getByText('Include in commit');
    expect(checkbox).toBeInTheDocument();
    fireEvent.click(checkbox);
    await waitFor(() => expect(git.stage).toHaveBeenCalledWith('/proj', 'src/f.ts'));
  });

  // The empty-cart hint explains a disabled commit button: only when nothing is staged.
  it('shows the empty-cart hint when stagedCount is 0 and hides it once something is staged', async () => {
    mountWith({ stagedCount: 0 });
    await waitFor(() => screen.getByText('Uncommitted changes'));
    expect(screen.getByText('Tick “Include in commit” on a change above to choose what gets committed.')).toBeInTheDocument();

    cleanup();
    mountWith({ stagedCount: 2 });
    await waitFor(() => screen.getByText('Uncommitted changes'));
    expect(screen.queryByText('Tick “Include in commit” on a change above to choose what gets committed.')).not.toBeInTheDocument();
  });

  // "Revert changes…" for tracked and untracked alike ("Delete file…" read as destroying it).
  it('revert button reads "Revert changes…" for a tracked file and calls onRequestDiscard(false)', async () => {
    const onRequestDiscard = vi.fn();
    mountWith({}, { onRequestDiscard });
    const btn = await waitFor(() => screen.getByRole('button', { name: 'Revert changes…' }));
    fireEvent.click(btn);
    expect(onRequestDiscard).toHaveBeenCalledWith(false);
  });

  it('revert button also reads "Revert changes…" for an untracked file and calls onRequestDiscard(true)', async () => {
    const onRequestDiscard = vi.fn();
    mountWith({
      uncommitted: {
        hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, lines: ['+new file'] }],
        counts: { added: 1, removed: 0 }, staged: false, untracked: true, inHead: false, binary: false, conflicted: false,
      },
    }, { onRequestDiscard });
    const btn = await waitFor(() => screen.getByRole('button', { name: 'Revert changes…' }));
    fireEvent.click(btn);
    expect(onRequestDiscard).toHaveBeenCalledWith(true);
  });

  it('surfaces a failed operation error verbatim', async () => {
    const git = mountWith({ stagedCount: 1 });
    git.commit.mockResolvedValueOnce({ ok: false, error: 'nothing added to commit' });
    await waitFor(() => screen.getByText('Uncommitted changes'));
    fireEvent.change(screen.getByPlaceholderText('Commit message'), { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Commit 1 staged file' }));
    // A plain sentence and Try again; git's own words are under Details.
    await waitFor(() => expect(screen.getByText('The commit couldn’t be made.')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Details' }));
    expect(screen.getByText('nothing added to commit')).toBeInTheDocument();
    // Try again runs the same commit, with the message still on screen.
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(git.commit).toHaveBeenCalledTimes(2));
    expect(git.commit).toHaveBeenLastCalledWith('/proj', 'x', 'src/f.ts');
  });

  it('surfaces a commit-diff fetch error instead of collapsing to "No direct changes"', async () => {
    const git = mountWith();
    git.commitFileDiff.mockResolvedValueOnce({ ok: false, error: 'fatal: bad object', hunks: [], binary: false });
    await waitFor(() => screen.getByText('fix: first'));
    fireEvent.click(screen.getByText('fix: first'));
    await waitFor(() => expect(screen.getByText('This commit’s changes couldn’t be loaded.')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Details' }));
    expect(screen.getByText('fatal: bad object')).toBeInTheDocument();
    expect(screen.queryByText(/no direct changes/i)).not.toBeInTheDocument();
    // Try again asks again without folding the card shut; the second answer draws.
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.getByText(/no direct changes/i)).toBeInTheDocument());
    expect(git.commitFileDiff).toHaveBeenCalledTimes(2);
  });

  it('renders externalError in the same slot as opError when there is no opError', async () => {
    const onRequestDiscard = vi.fn();
    mountWith({}, { externalError: 'fatal: could not restore f.ts', onRequestDiscard });
    await waitFor(() => screen.getByText('Uncommitted changes'));
    expect(screen.getByText('The changes couldn’t be reverted.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Details' }));
    expect(screen.getByText('fatal: could not restore f.ts')).toBeInTheDocument();
    // A failed revert's Try again opens the same confirm again (destructive: it still asks).
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(onRequestDiscard).toHaveBeenCalledWith(false);
  });

  it('calls onExternalErrorClear at the top of a new run() (stage/unstage)', async () => {
    const onExternalErrorClear = vi.fn();
    const git = mountWith({}, { onExternalErrorClear });
    await waitFor(() => screen.getByText('Include in commit'));
    fireEvent.click(screen.getByText('Include in commit'));
    await waitFor(() => expect(git.stage).toHaveBeenCalledWith('/proj', 'src/f.ts'));
    expect(onExternalErrorClear).toHaveBeenCalledTimes(1);
  });

  it('a blocked run() (busy guard) does not call onExternalErrorClear', async () => {
    const onExternalErrorClear = vi.fn();
    const git = mountWith({}, { onExternalErrorClear });
    await waitFor(() => screen.getByText('Include in commit'));
    let resolveStage: (v: { ok: boolean }) => void = () => {};
    git.stage.mockReturnValueOnce(new Promise((resolve) => { resolveStage = resolve; }));
    const btn = screen.getByText('Include in commit');
    fireEvent.click(btn); // first call clears
    fireEvent.click(btn); // second call is blocked by the busy guard — no additional clear
    expect(onExternalErrorClear).toHaveBeenCalledTimes(1);
    resolveStage({ ok: true });
    await waitFor(() => expect(git.stage).toHaveBeenCalledTimes(1));
  });

  // A conflicted file gets a review card like a modified one, plus a Conflict badge (no resolution UI).
  it('shows a Conflict badge on the uncommitted card for a conflicted file, and none otherwise', async () => {
    mountWith({ uncommitted: { ...review.uncommitted!, conflicted: true } });
    await waitFor(() => screen.getByText('Uncommitted changes'));
    expect(screen.getByText('Conflict')).toBeInTheDocument();
    // The rest of the card is unchanged: diff visible, revert intact, and the
    // checkbox present (but disabled — pinned separately below).
    expect(screen.getByText('old line')).toBeInTheDocument();
    expect(screen.getByText('Include in commit')).toBeInTheDocument();

    cleanup();
    mountWith();
    await waitFor(() => screen.getByText('Uncommitted changes'));
    expect(screen.queryByText('Conflict')).not.toBeInTheDocument();
  });

  // `git add` on an unmerged file stages the <<<<<<< markers as content and unstaging cannot undo it, so
  // Include in commit is disabled and must not reach git.stage.
  it('disables Include in commit for a conflicted file and never calls stage', async () => {
    const git = mountWith({ uncommitted: { ...review.uncommitted!, conflicted: true } });
    await waitFor(() => screen.getByText('Uncommitted changes'));
    const checkbox = screen.getByText('Include in commit').closest('button')!;
    expect(checkbox).toBeDisabled();
    expect(checkbox).toHaveAttribute('data-hint', 'Resolve the conflict before committing this file');
    fireEvent.click(checkbox);
    expect(git.stage).not.toHaveBeenCalled();
    expect(git.unstage).not.toHaveBeenCalled();
    // Non-conflicted control: same click path stays enabled and stages.
    cleanup();
    const git2 = mountWith();
    await waitFor(() => screen.getByText('Include in commit'));
    const enabled = screen.getByText('Include in commit').closest('button')!;
    expect(enabled).toBeEnabled();
    expect(enabled).not.toHaveAttribute('data-hint');
    fireEvent.click(enabled);
    await waitFor(() => expect(git2.stage).toHaveBeenCalledWith('/proj', 'src/f.ts'));
  });

  // refresh() refetches page one while extraLog keeps "Show more" pages: dedupe by sha, or commits repeat
  // and the next skip jumps unseen ones. Clearing extraLog instead would collapse opened history.
  it('a git:changed refresh after Show more neither duplicates commits nor overcounts the next skip', async () => {
    const entry = (ch: string, subject: string) => ({
      sha: ch.repeat(40), shortSha: ch.repeat(7), subject,
      authorDate: '2026-07-22T10:00:00Z', pathAtCommit: 'src/f.ts', counts: null,
    });
    const [a, b, c, d] = [entry('a', 'fix: A'), entry('b', 'fix: B'), entry('c', 'fix: C'), entry('d', 'fix: D')];
    let changed: () => void = () => {};
    const fileReview = vi.fn()
      .mockResolvedValueOnce({ ...review, uncommitted: null, log: [a, b], hasMore: true }) // initial
      .mockResolvedValueOnce({ ...review, uncommitted: null, log: [c, d], hasMore: true }) // Show more
      // refresh after history shifted (A gone): page one now overlaps extraLog's C
      .mockResolvedValueOnce({ ...review, uncommitted: null, log: [b, c], hasMore: true })
      .mockResolvedValue({ ...review, uncommitted: null, log: [], hasMore: false }); // final Show more
    (window as any).claude = {
      git: {
        fileReview,
        commitFileDiff: vi.fn(async () => ({ ok: true, hunks: [], binary: false })),
        onChanged: vi.fn((cb: () => void) => { changed = cb; return () => {}; }),
      },
    };
    render(
      <GitReviewView
        projectRoot="/proj" relPath="src/f.ts" fileName="f.ts"
        onBack={() => {}} onRequestDiscard={() => {}}
      />,
    );
    await waitFor(() => screen.getByText('fix: A'));
    fireEvent.click(screen.getByRole('button', { name: /Show more/ }));
    await waitFor(() => screen.getByText('fix: D'));
    expect(fileReview).toHaveBeenLastCalledWith('/proj', 'src/f.ts', { logSkip: 2 });

    changed(); // git:changed -> refresh() refetches page one only
    await waitFor(() => expect(screen.queryByText('fix: A')).not.toBeInTheDocument());
    // C sits in BOTH the refreshed page one and extraLog — must render once.
    expect(screen.getAllByText('fix: C')).toHaveLength(1);
    // Already-shown history is NOT yanked away (the dedupe-vs-clear choice).
    expect(screen.getByText('fix: B')).toBeInTheDocument();
    expect(screen.getByText('fix: D')).toBeInTheDocument();

    // Next skip counts the deduped visible list (3), not the raw sum (4).
    fireEvent.click(screen.getByRole('button', { name: /Show more/ }));
    await waitFor(() =>
      expect(fileReview).toHaveBeenLastCalledWith('/proj', 'src/f.ts', { logSkip: 3 }));
  });

  it('serializes overlapping stage/unstage clicks through run()', async () => {
    const git = mountWith();
    await waitFor(() => screen.getByText('Include in commit'));
    let resolveStage: (v: { ok: boolean }) => void = () => {};
    git.stage.mockReturnValueOnce(new Promise((resolve) => { resolveStage = resolve; }));
    const btn = screen.getByText('Include in commit');
    fireEvent.click(btn);
    fireEvent.click(btn); // second click while the first op is still in-flight
    expect(git.stage).toHaveBeenCalledTimes(1);
    resolveStage({ ok: true });
    await waitFor(() => expect(git.stage).toHaveBeenCalledTimes(1));
  });
});

describe('GitReviewCard highlight', () => {
  it('lights the whole card when its header is pointed at, never a header band', async () => {
    // The header tint must not run edge to edge and stop in a hard line above the opened changes.
    const { GitReviewCard } = await import('./GitReviewCard');
    // WHY no class check: the highlight's looks (which class tints, where) are judged on the before/after
    // screenshots (test-suite-hygiene.md: never pin styling). What a test can hold is that the header is
    // still one button that toggles the card.
    const onToggle = vi.fn();
    render(<GitReviewCard expanded onToggle={onToggle} headerLeft={<span>abc fix</span>}><p>diff</p></GitReviewCard>);
    fireEvent.click(screen.getByRole('button', { name: /abc fix/ }));
    expect(onToggle).toHaveBeenCalledTimes(1);
  });
});

// A failed read says so; a stale review gets the thin strip; a slow read claims nothing false.
describe('GitReviewView failed reads', () => {
  const mountFailing = (fileReview: ReturnType<typeof vi.fn>) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    (window as any).claude = { git: { fileReview, commitFileDiff: vi.fn(), stage: vi.fn(), unstage: vi.fn(), commit: vi.fn(), onChanged: vi.fn(() => () => {}) } };
    render(<GitReviewView projectRoot="/proj" relPath="src/f.ts" fileName="f.ts" onBack={() => {}} onRequestDiscard={() => {}} />);
  };

  it('first read fails: "Couldn\'t load this file\'s changes." with Try again, which recovers', async () => {
    const fileReview = vi.fn().mockRejectedValueOnce(new Error('git not found')).mockResolvedValue(review);
    mountFailing(fileReview);
    expect(await screen.findByText("Couldn't load this file's changes.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.getByText('Uncommitted changes')).toBeInTheDocument());
    expect(screen.queryByText(/Couldn't load this file/)).toBeNull();
  });

  it('shows nothing while the first read is only slow', async () => {
    mountFailing(vi.fn(() => new Promise(() => {})));
    await new Promise((r) => setTimeout(r, 30)); // settle (negative: no error appears)
    expect(screen.queryByText(/Couldn't/)).toBeNull();
  });

  it('a later refresh that fails over an older review shows the thin strip, and the next good read clears it', async () => {
    let changed: () => void = () => {};
    const fileReview = vi.fn().mockResolvedValueOnce(review).mockRejectedValueOnce(new Error('locked')).mockResolvedValue(review);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    (window as any).claude = { git: { fileReview, commitFileDiff: vi.fn(), stage: vi.fn(), unstage: vi.fn(), commit: vi.fn(), onChanged: vi.fn((cb: () => void) => { changed = cb; return () => {}; }) } };
    render(<GitReviewView projectRoot="/proj" relPath="src/f.ts" fileName="f.ts" onBack={() => {}} onRequestDiscard={() => {}} />);
    await screen.findByText('Uncommitted changes');
    changed();
    expect(await screen.findByText(/Couldn't refresh/)).toBeInTheDocument();
    expect(screen.getByText('Uncommitted changes')).toBeInTheDocument(); // older content stays
    changed();
    await waitFor(() => expect(screen.queryByText(/Couldn't refresh/)).toBeNull());
  });

  it('Show more that fails says "Couldn\'t load more history." with Try again', async () => {
    const fileReview = vi.fn().mockResolvedValueOnce({ ...review, hasMore: true }).mockRejectedValueOnce(new Error('x')).mockResolvedValue({ ...review, hasMore: false });
    mountFailing(fileReview);
    fireEvent.click(await screen.findByRole('button', { name: 'Show more' }));
    expect(await screen.findByText("Couldn't load more history.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByText(/Couldn't load more/)).toBeNull());
  });

  // The Show more notice clears when moot, not only through its own Try again.
  it('the Show more notice clears when a later refresh succeeds, and when another file is opened', async () => {
    let changed: () => void = () => {};
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const fileReview = vi.fn()
      .mockResolvedValueOnce({ ...review, hasMore: true }).mockRejectedValueOnce(new Error('x')).mockResolvedValue({ ...review, hasMore: true });
    (window as any).claude = { git: { fileReview, commitFileDiff: vi.fn(), stage: vi.fn(), unstage: vi.fn(), commit: vi.fn(), onChanged: vi.fn((cb: () => void) => { changed = cb; return () => {}; }) } };
    const ui = (rel: string) => <GitReviewView projectRoot="/proj" relPath={rel} fileName="f.ts" onBack={() => {}} onRequestDiscard={() => {}} />;
    const view = render(ui('src/f.ts'));
    fireEvent.click(await screen.findByRole('button', { name: 'Show more' }));
    expect(await screen.findByText("Couldn't load more history.")).toBeInTheDocument();
    changed(); // a successful refresh
    await waitFor(() => expect(screen.queryByText("Couldn't load more history.")).toBeNull());
    // and a different file: fail again, then switch
    fileReview.mockRejectedValueOnce(new Error('y'));
    fireEvent.click(await screen.findByRole('button', { name: 'Show more' }));
    expect(await screen.findByText("Couldn't load more history.")).toBeInTheDocument();
    view.rerender(ui('src/other.ts'));
    await waitFor(() => expect(screen.queryByText("Couldn't load more history.")).toBeNull());
  });
});

// git:changed only covers .git. An edit to the file itself has to re-read the diff, or Include and Revert act on
// lines that were never shown.
describe('GitReviewView when the file changes on disk', () => {
  function mountWatching() {
    let fire: (evt: unknown) => void = () => {};
    const fileReview = vi.fn(async () => review);
    (window as any).claude = {
      git: { fileReview, commitFileDiff: vi.fn(), stage: vi.fn(), unstage: vi.fn(), commit: vi.fn(), onChanged: vi.fn(() => () => {}) },
      artifacts: { onChanged: vi.fn((cb: (evt: unknown) => void) => { fire = cb; return () => {}; }) },
    };
    render(<GitReviewView projectRoot="/proj" relPath="src/f.ts" artifactId="art_f" fileName="f.ts" onBack={() => {}} onRequestDiscard={() => {}} />);
    return { fileReview, fire: (evt: unknown) => fire(evt) };
  }

  it('reads again for this file, once for a burst', async () => {
    const { fileReview, fire } = mountWatching();
    await waitFor(() => expect(fileReview).toHaveBeenCalledTimes(1));
    fire({ projectRoot: '/proj', artifactId: 'art_f' });
    fire({ projectRoot: '/proj', artifactId: 'src/f.ts' });
    await waitFor(() => expect(fileReview).toHaveBeenCalledTimes(2));
  });

  it('ignores another file and another project', async () => {
    const { fileReview, fire } = mountWatching();
    await waitFor(() => expect(fileReview).toHaveBeenCalledTimes(1));
    fire({ projectRoot: '/proj', artifactId: 'src/other.ts' });
    fire({ projectRoot: '/elsewhere', artifactId: 'art_f' });
    // settle (negative assertion): longer than the 300ms debounce.
    await new Promise((r) => setTimeout(r, 500));
    expect(fileReview).toHaveBeenCalledTimes(1);
  });

  it('reads again when the window is focused, for files the project watcher does not cover', async () => {
    const { fileReview } = mountWatching();
    await waitFor(() => expect(fileReview).toHaveBeenCalledTimes(1));
    fireEvent.focus(window);
    await waitFor(() => expect(fileReview).toHaveBeenCalledTimes(2));
  });
});

describe('GitReviewView commit on a computer where git has no name and email', () => {
  it('says what is missing instead of only that it failed, and keeps git\'s words', async () => {
    const git = mountWith({ stagedCount: 1 });
    git.commit.mockResolvedValue({ ok: false, error: 'Author identity unknown\n\n*** Please tell me who you are.\n\nfatal: unable to auto-detect email address' });
    await waitFor(() => screen.getByText('Uncommitted changes'));
    fireEvent.change(screen.getByPlaceholderText('Commit message'), { target: { value: 'msg' } });
    fireEvent.click(screen.getByRole('button', { name: 'Commit 1 staged file' }));
    expect(await screen.findByText('Git doesn’t have your name and email yet. Ask the assistant to set them up, then try again.')).toBeInTheDocument();
    expect(screen.queryByText('The commit couldn’t be made.')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    fireEvent.click(screen.getByText('Details'));
    expect(screen.getByText(/Please tell me who you are/)).toBeInTheDocument();
  });
});

// Escape or Back unmounts the view; a message typed there must not go with it.
describe('GitReviewView typed commit message', () => {
  const box = () => screen.getByPlaceholderText('Commit message') as HTMLTextAreaElement;

  it('is still there when the review is opened again, and gone once committed', async () => {
    mountWith({ stagedCount: 1 }, { projectRoot: '/draft' });
    await waitFor(() => screen.getByText('Uncommitted changes'));
    fireEvent.change(box(), { target: { value: 'half a thought' } });
    cleanup();
    mountWith({ stagedCount: 1 }, { projectRoot: '/draft' });
    await waitFor(() => screen.getByText('Uncommitted changes'));
    expect(box().value).toBe('half a thought');
    fireEvent.click(screen.getByRole('button', { name: 'Commit 1 staged file' }));
    await waitFor(() => expect(box().value).toBe(''));
    cleanup();
    mountWith({ stagedCount: 1 }, { projectRoot: '/draft' });
    await waitFor(() => screen.getByText('Uncommitted changes'));
    expect(box().value).toBe('');
  });
});

describe('GitReviewView with nothing to show', () => {
  it('says it is loading, then that there is nothing, never a blank panel', async () => {
    mountWith({ uncommitted: null, log: [] });
    expect(screen.getByText('Loading changes…')).toBeInTheDocument();
    expect(await screen.findByText('No changes to review')).toBeInTheDocument();
    expect(screen.queryByText('Loading changes…')).toBeNull();
  });
});
