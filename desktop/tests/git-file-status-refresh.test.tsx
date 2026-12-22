// @vitest-environment jsdom
// Keeps the git footer cheap (one git:file-status costs three git subprocesses):
//   1. another file's change does not re-ask
//   2. this file's does, matched by relative path or sidecar id
//   3. git:changed re-asks unconditionally (branch and staged state change)
//   4. artifact bursts are debounced
//   5. git:changed is answered IMMEDIATELY, as GitReviewView above the footer does
//   6. an ignore-rule file is never "another file"
//   7. switching files drops the pending refresh
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, waitFor } from '@testing-library/react';
import { useGitFileStatus } from '../src/renderer/hooks/useGitFileStatus';

const fileStatus = vi.fn();
let artifactListeners: ((evt: any) => void)[] = [];
let gitListeners: (() => void)[] = [];

const ROOT = '/proj';
const OPEN_REL = 'docs/open.md';
const OPEN_ID = 'art_open';

function Probe({ relPath = OPEN_REL, artifactId = OPEN_ID }: { relPath?: string; artifactId?: string | null }) {
  const status = useGitFileStatus(ROOT, relPath, true, artifactId);
  return <div data-testid="branch">{status?.branch ?? '-'}</div>;
}

beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  artifactListeners = [];
  gitListeners = [];
  fileStatus.mockResolvedValue({ ok: true, isRepo: true, branch: 'main', counts: null, hasHistory: true, staged: false, conflicted: false });
  (window as any).claude = {
    git: {
      fileStatus,
      watch: () => Promise.resolve({ ok: true }),
      unwatch: () => Promise.resolve({ ok: true }),
      onChanged: (fn: () => void) => { gitListeners.push(fn); return () => {}; },
    },
    artifacts: {
      onChanged: (fn: (evt: any) => void) => { artifactListeners.push(fn); return () => {}; },
    },
  };
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks(); });

const emitArtifact = (evt: any) => artifactListeners.forEach((fn) => fn(evt));
const settleDebounce = async () => { await vi.advanceTimersByTimeAsync(400); };

describe('useGitFileStatus refresh filter', () => {
  it('answers once on mount', async () => {
    render(<Probe />);
    await waitFor(() => expect(fileStatus).toHaveBeenCalledTimes(1));
  });

  it('ignores a change to a DIFFERENT file', async () => {
    render(<Probe />);
    await waitFor(() => expect(fileStatus).toHaveBeenCalledTimes(1));
    emitArtifact({ projectRoot: ROOT, artifactId: 'docs/other.md', kind: 'edit', by: 'external' });
    emitArtifact({ projectRoot: ROOT, artifactId: 'art_somethingelse', kind: 'edit', by: 'agent' });
    await settleDebounce();
    expect(fileStatus).toHaveBeenCalledTimes(1);
  });

  it('re-asks for THIS file, by path or by sidecar id', async () => {
    render(<Probe />);
    await waitFor(() => expect(fileStatus).toHaveBeenCalledTimes(1));
    emitArtifact({ projectRoot: ROOT, artifactId: OPEN_REL, kind: 'edit', by: 'external' });
    await settleDebounce();
    expect(fileStatus).toHaveBeenCalledTimes(2);
    emitArtifact({ projectRoot: ROOT, artifactId: OPEN_ID, kind: 'edit', by: 'agent' });
    await settleDebounce();
    expect(fileStatus).toHaveBeenCalledTimes(3);
  });

  it('re-asks when the broadcaster could not name a file', async () => {
    // A null id means "something changed, we cannot say what" — showing a stale
    // footer is worse than one extra read.
    render(<Probe />);
    await waitFor(() => expect(fileStatus).toHaveBeenCalledTimes(1));
    emitArtifact({ projectRoot: ROOT, artifactId: null, kind: 'exclude', by: 'user' });
    await settleDebounce();
    expect(fileStatus).toHaveBeenCalledTimes(2);
  });

  it('ignores another project entirely', async () => {
    render(<Probe />);
    await waitFor(() => expect(fileStatus).toHaveBeenCalledTimes(1));
    emitArtifact({ projectRoot: '/other-proj', artifactId: OPEN_REL, kind: 'edit', by: 'external' });
    await settleDebounce();
    expect(fileStatus).toHaveBeenCalledTimes(1);
  });

  it('still re-asks on any git:changed — branch and staged state are repo-wide', async () => {
    render(<Probe />);
    await waitFor(() => expect(fileStatus).toHaveBeenCalledTimes(1));
    gitListeners.forEach((fn) => fn());
    await settleDebounce();
    expect(fileStatus).toHaveBeenCalledTimes(2);
  });

  it('answers a git:changed IMMEDIATELY — no debounce', async () => {
    // GitReviewView re-reads git:changed with no delay, so a debounced footer would contradict it. No timer
    // advance here.
    render(<Probe />);
    await waitFor(() => expect(fileStatus).toHaveBeenCalledTimes(1));
    gitListeners.forEach((fn) => fn());
    expect(fileStatus).toHaveBeenCalledTimes(2);
  });

  it('re-asks when an IGNORE-RULE file changes, though it is another file', async () => {
    // .gitignore decides whether the open file is untracked at all, and
    // gitFileStatus branches on that (worktree add-counts vs diff --numstat).
    // Filtered out, the footer keeps counts for a file git no longer tracks.
    render(<Probe />);
    await waitFor(() => expect(fileStatus).toHaveBeenCalledTimes(1));
    emitArtifact({ projectRoot: ROOT, artifactId: '.gitignore', kind: 'edit', by: 'agent' });
    await settleDebounce();
    expect(fileStatus).toHaveBeenCalledTimes(2);
    emitArtifact({ projectRoot: ROOT, artifactId: 'sub/dir/.gitattributes', kind: 'edit', by: 'external' });
    await settleDebounce();
    expect(fileStatus).toHaveBeenCalledTimes(3);
  });

  it('drops a pending refresh when the user switches files', async () => {
    // The debounce timer belongs to the effect run that created it. If it were
    // not cleared, a burst on the OLD file would land ~300ms after the switch
    // and answer for a path that is no longer on screen.
    const { rerender } = render(<Probe />);
    await waitFor(() => expect(fileStatus).toHaveBeenCalledTimes(1));
    emitArtifact({ projectRoot: ROOT, artifactId: OPEN_REL, kind: 'edit', by: 'external' });
    rerender(<Probe relPath="docs/second.md" artifactId="art_second" />);
    await waitFor(() => expect(fileStatus).toHaveBeenCalledTimes(2));
    await settleDebounce();
    // Exactly the mount read for the new file — the old file's pending refresh
    // never fired.
    expect(fileStatus).toHaveBeenCalledTimes(2);
    expect(fileStatus).toHaveBeenLastCalledWith(ROOT, 'docs/second.md');
  });

  it('collapses a burst of this file\'s own changes into ONE answer', async () => {
    // A save emits several events in quick succession; three git processes per
    // event is the cost being removed.
    render(<Probe />);
    await waitFor(() => expect(fileStatus).toHaveBeenCalledTimes(1));
    for (let i = 0; i < 8; i++) emitArtifact({ projectRoot: ROOT, artifactId: OPEN_REL, kind: 'edit', by: 'external' });
    await settleDebounce();
    expect(fileStatus).toHaveBeenCalledTimes(2);
  });

  it('re-asks when the open file gains a new id, without blanking the footer', async () => {
    // A file opened from a chat path gets a permanent id on the assistant's first write, announced under the
    // NEW id: the footer re-asks then and keeps showing what it had.
    const { getByTestId, rerender } = render(<Probe artifactId={OPEN_REL} />);
    await waitFor(() => expect(getByTestId('branch').textContent).toBe('main'));
    fileStatus.mockResolvedValue({ ok: true, isRepo: true, branch: 'after-write', counts: null, hasHistory: true, staged: false, conflicted: false });
    rerender(<Probe artifactId="art_new" />);
    expect(getByTestId('branch').textContent).toBe('main');
    await waitFor(() => expect(getByTestId('branch').textContent).toBe('after-write'));
    expect(fileStatus).toHaveBeenCalledTimes(2);
  });
});

