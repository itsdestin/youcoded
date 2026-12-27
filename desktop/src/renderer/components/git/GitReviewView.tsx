// The drawer's review sub-view: a live read of git state (staging is the real index), refreshed on git:changed
// (.git) and when the file itself changes. The drawer's top bar stays in the host.
import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { UnifiedDiff } from '../diff/UnifiedDiff';
import { formatRelativeTime } from '../../utils/format-time';
import { Button, CheckboxMark, Chip, EmptyState, ErrorState, LoadingState, Pill, Textarea, Tooltip } from '../ui';
import { GitReviewCard } from './GitReviewCard';
import { changeTouchesFile } from '../../hooks/useGitFileStatus';
import type { GitFileReviewResult, GitLogEntry } from '../../../shared/git-types';
import type { StructuredPatchHunk } from '../../../shared/types';

export interface GitReviewViewProps {
  projectRoot: string;
  /** project-root-relative path of the file under review (artifact.path) */
  relPath: string;
  fileName: string;
  /** the watcher names a tracked file by this id, not its path */
  artifactId?: string | null;
  onBack: () => void;
  /** open the discard confirm; willTrash = HEAD has no copy */
  onRequestDiscard: (willTrash: boolean) => void;
  /** A failed discard from the caller, shown in the same error slot as opError. */
  externalError?: string | null;
  /** A watched chat's copy: changes and history are read, nothing is staged, committed or reverted. WHY: a revert goes back to THIS device's
   *  last commit and then syncs, undoing the running device's work; a commit would land only in this device's history. */
  readOnly?: boolean;
  /** Called when a new git op starts, so a stale external error clears. */
  onExternalErrorClear?: () => void;
}

// Typed commit messages, per project: Escape or Back unmounts this view and must not throw the words away.
const commitDrafts = new Map<string, string>();

function gitApi(): any {
  return window.claude?.git;
}

/** Plain sentence, Try again, and git's own words under Details (never dropped). */
function GitFailure({ sentence, detail, onRetry }: { sentence: string; detail: string; onRetry: () => void }) {
  return (
    <div className="space-y-2">
      <ErrorState variant="inline" message={sentence} onRetry={onRetry} details={detail} />
    </div>
  );
}

type OpKind = 'include' | 'exclude' | 'commit';
const OP_FAILED: Record<OpKind, string> = {
  include: 'This file couldn’t be added to the commit.',
  exclude: 'This file couldn’t be taken out of the commit.',
  commit: 'The commit couldn’t be made.',
};
// A computer git was never set up on: every commit fails, and Try again alone cannot help.
const NO_GIT_IDENTITY = /Please tell me who you are|Author identity unknown|unable to auto-detect email address|empty ident name/;
const unmergedNames = (files: string[]) =>
  files.slice(0, 3).join(', ') + (files.length > 3 ? ` and ${files.length - 3} more` : '');
const opSentence = (kind: OpKind, detail: string) => (kind === 'commit' && NO_GIT_IDENTITY.test(detail)
  ? 'Git doesn’t have your name and email yet. Ask the assistant to set them up, then try again.'
  : OP_FAILED[kind]);

/** Include in commit and Revert, under the file's uncommitted changes. */
function FileActions({ uncommitted, busy, onToggle, onDiscard }: {
  uncommitted: NonNullable<GitFileReviewResult['uncommitted']>; busy: boolean; onToggle: () => void; onDiscard: (willTrash: boolean) => void;
}) {
  return (
    <div className="flex items-center gap-1.5 mt-2">
      {/* Untracked files can be included too: staging one is a plain `git add`. */}
      <Tooltip text={uncommitted.conflicted ? 'Resolve the conflict before committing this file' : ''}>
      {/* The whole line is the button, so it carries a CheckboxMark, not a Checkbox. */}
      <button
        type="button"
        role="checkbox"
        aria-checked={uncommitted.staged}
        // `git add` on an unmerged file marks it resolved with the <<<<<<< markers
        // staged, and unstaging can't undo that.
        disabled={busy || uncommitted.conflicted}
        onClick={onToggle}
        className="flex items-center gap-1.5 text-2xs text-fg-2 hover:text-fg transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
      >
        <CheckboxMark checked={uncommitted.staged} />
        Include in commit
      </button>
      </Tooltip>
      <div className="flex-1" />
      <Button variant="danger-outline" size="sm" onClick={() => onDiscard(!uncommitted.inHead)}>
        Revert changes…
      </Button>
    </div>
  );
}

export function GitReviewView({
  projectRoot, relPath, fileName, artifactId, onBack, onRequestDiscard,
  externalError, onExternalErrorClear, readOnly,
}: GitReviewViewProps) {
  const [review, setReview] = useState<GitFileReviewResult | null>(null);
  const [extraLog, setExtraLog] = useState<GitLogEntry[]>([]);
  // The sha ending page one when "Show more" first ran. If a refreshed page one lacks it,
  // history was rewritten: drop the extra pages, or --skip would jump over commits. An amend
  // of the tip alone keeps it.
  const [extraAnchor, setExtraAnchor] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(['uncommitted']));
  // A failed commit diff shows git's words, never the same 'empty' as a change-free commit.
  const [commitDiffs, setCommitDiffs] = useState<Map<string, StructuredPatchHunk[] | 'loading' | 'empty' | { error: string }>>(new Map());
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const message = commitDrafts.get(projectRoot) ?? '';
  const setMessage = (text: string) => {
    if (text) commitDrafts.set(projectRoot, text); else commitDrafts.delete(projectRoot);
    redraw();
  };
  const [busy, setBusy] = useState(false);
  // The kind names the failed op in the notice and picks what Try again runs.
  const [opError, setOpError] = useState<{ kind: OpKind; detail: string; timedOut?: boolean } | null>(null);
  const aliveRef = useRef(true);

  // Set by the newest read only; cleared by any success.
  const [loadFailed, setLoadFailed] = useState(false);
  const [moreFailed, setMoreFailed] = useState(false);
  const readSeq = useRef(0);
  // A different file is a different list.
  useEffect(() => { setMoreFailed(false); }, [projectRoot, relPath]);
  const refresh = useCallback(() => {
    const mine = ++readSeq.current;
    const api = gitApi();
    if (!api?.fileReview) return;
    Promise.resolve(api.fileReview(projectRoot, relPath))
      .then((r: GitFileReviewResult) => {
        if (!aliveRef.current || mine !== readSeq.current) return; // unmounted, or a newer read took over
        if (r?.ok) { setReview(r); setLoadFailed(false); setMoreFailed(false); }
        else { console.warn('[git-review] read refused:', (r as { error?: unknown } | null)?.error); setLoadFailed(true); }
      })
      .catch((e: unknown) => { if (aliveRef.current && mine === readSeq.current) { console.warn('[git-review] read failed:', e); setLoadFailed(true); } });
  }, [projectRoot, relPath]);

  useEffect(() => {
    aliveRef.current = true;
    refresh();
    // Only listens: the `git:watch` subscription that produces these events is the host
    // footer's (useGitFileStatus).
    const off = gitApi()?.onChanged?.(() => refresh()) ?? (() => {});
    // An edit to the file never touches .git, and a stale diff means Include and Revert act on unseen lines.
    let timer: ReturnType<typeof setTimeout> | null = null;
    const offArtifacts = window.claude?.artifacts?.onChanged?.((evt: unknown) => {
      if (!changeTouchesFile(evt, projectRoot, relPath, artifactId)) return;
      if (timer) clearTimeout(timer);
      timer = setTimeout(refresh, 300);
    }) ?? (() => {});
    // The project watcher skips dot-folders and nested repos; coming back from another editor covers those.
    window.addEventListener('focus', refresh);
    return () => {
      aliveRef.current = false;
      if (timer) clearTimeout(timer);
      off();
      offArtifacts();
      window.removeEventListener('focus', refresh);
    };
  }, [refresh, projectRoot, relPath, artifactId]);

  const toggle = (key: string) => setExpanded((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });

  const expandCommit = (entry: GitLogEntry) => {
    toggle(entry.sha);
    if (!commitDiffs.has(entry.sha)) loadCommitDiff(entry);
  };

  // Separate from expandCommit so Try again doesn't fold the card.
  const loadCommitDiff = (entry: GitLogEntry) => {
    const sha = entry.sha;
    setCommitDiffs((m) => new Map(m).set(sha, 'loading'));
    // pathAtCommit: `git log --follow` crosses renames, and the current path gives an empty
    // diff for older commits. renamedFrom pairs the rename commit (-M).
    gitApi()?.commitFileDiff?.(projectRoot, sha, entry.pathAtCommit ?? relPath, entry.renamedFrom)
      .then((d: { ok: boolean; hunks: StructuredPatchHunk[]; error?: string }) => {
        if (!aliveRef.current) return;
        // ok:false is a failure, not "no changes".
        if (!d.ok) { setCommitDiffs((m) => new Map(m).set(sha, { error: d.error ?? 'Couldn’t load this commit’s changes.' })); return; }
        setCommitDiffs((m) => new Map(m).set(sha, d.hunks.length > 0 ? d.hunks : 'empty'));
      })
      .catch((e: unknown) => {
        if (aliveRef.current) {
          setCommitDiffs((m) => new Map(m).set(sha, { error: e instanceof Error ? e.message : String(e) }));
        }
      });
  };

  // Dedupe by sha instead of clearing extraLog: refresh runs on this view's own stage and
  // commit too, which must not collapse opened history or render a sha twice.
  const reviewLog = review?.log ?? [];
  const pageOneShas = new Set(reviewLog.map((e) => e.sha));
  // Computed during render so the refresh that revealed a rewrite already shows the right list.
  const rewritten = extraAnchor !== null && reviewLog.length > 0 && !pageOneShas.has(extraAnchor);
  useEffect(() => {
    if (rewritten) { setExtraLog([]); setExtraAnchor(null); }
  }, [rewritten]);
  const log = [...reviewLog, ...(rewritten ? [] : extraLog.filter((e) => !pageOneShas.has(e.sha)))];

  const showMore = () => {
    // The deduped visible count: an overcounted --skip silently drops commits.
    const skip = log.length;
    if (extraAnchor === null && reviewLog.length > 0) setExtraAnchor(reviewLog[reviewLog.length - 1].sha);
    setMoreFailed(false);
    Promise.resolve(gitApi()?.fileReview?.(projectRoot, relPath, { logSkip: skip }))
      .then((r: GitFileReviewResult) => {
        if (aliveRef.current && !r?.ok) { console.warn('[git-review] show more refused:', (r as { error?: unknown } | null)?.error); setMoreFailed(true); return; }
        if (aliveRef.current && r?.ok) {
          // Same dedupe: a page can be fetched twice.
          setExtraLog((prev) => {
            const have = new Set(prev.map((e) => e.sha));
            return [...prev, ...r.log.filter((e) => !have.has(e.sha))];
          });
          setReview((prev) => (prev ? { ...prev, hasMore: r.hasMore } : prev));
        }
      })
      .catch((e: unknown) => { if (aliveRef.current) { console.warn('[git-review] show more failed:', e); setMoreFailed(true); } });
  };

  const run = async (kind: OpKind, op: () => Promise<{ ok: boolean; error?: string; timedOut?: boolean }>) => {
    // One git op at a time, or a second wipes the first's error mid-flight.
    if (busy) return false;
    setBusy(true);
    setOpError(null);
    // A new op supersedes a stale external error.
    onExternalErrorClear?.();
    try {
      const r = await op();
      // git's real stderr, never a guessed cause.
      if (!r.ok) setOpError({ kind, detail: r.error ?? '', timedOut: r.timedOut });
      else refresh();
      return r.ok;
    } finally { setBusy(false); }
  };

  const stagedCount = review?.stagedCount ?? 0;
  const unmerged = review?.unmerged ?? [];
  const mergeReady = review?.mergeReady ?? false;
  // git refuses any commit while a file is unmerged; a resolved merge commits even with nothing staged.
  const canCommit = !busy && unmerged.length === 0 && (stagedCount > 0 || mergeReady) && message.trim().length > 0;
  const uncommitted = review?.uncommitted ?? null;

  // Named, so Try again runs exactly what the control runs, with the current message.
  const toggleInclude = () => {
    if (!uncommitted) return;
    void run(uncommitted.staged ? 'exclude' : 'include', () => (uncommitted.staged
      ? gitApi().unstage(projectRoot, relPath)
      : gitApi().stage(projectRoot, relPath)));
  };
  const commitNow = async () => {
    const ok = await run('commit', () => gitApi().commit(projectRoot, message, relPath));
    if (ok) setMessage('');
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      {/* sub-header beneath the drawer's top bar */}
      <div className="flex items-center gap-1.5 px-2 py-1.5 border-b border-edge-dim bg-well shrink-0">
        <Tooltip text="Back to file view">
        <Button variant="ghost" size="icon" onClick={onBack} aria-label="Back to file view" className="shrink-0">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round">
            <path d="M19 12H5M11 18l-6-6 6-6" />
          </svg>
        </Button>
        </Tooltip>
        <span className="text-xs font-medium text-fg-2 truncate">Reviewing changes for “{fileName}”</span>
        <div className="flex-1" />
        {review?.branch && (
          <Chip title="Current branch">
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round">
              <circle cx="6" cy="6" r="2.5" /><circle cx="6" cy="18" r="2.5" /><circle cx="18" cy="8" r="2.5" />
              <path d="M6 8.5v7M18 10.5c0 3-4 3.5-7 3.5" />
            </svg>
            {review.branch}
          </Chip>
        )}
      </div>

      {/* card timeline */}
      <div className="scroll-mask flex-1 min-h-0 overflow-y-auto p-3 flex flex-col gap-2">
        {/* A failed first read fills the area; a failed refresh keeps the old review with a strip. */}
        {loadFailed && !review && (
          <ErrorState variant="inline" message="Couldn't load this file's changes." onRetry={refresh} />
        )}
        {loadFailed && !!review && (
          <ErrorState variant="inline" message="Couldn't refresh this file's changes, so what's shown may be out of date." onRetry={refresh} />
        )}
        {!review && !loadFailed && <LoadingState what="changes" />}
        {review && !uncommitted && log.length === 0 && <EmptyState message="No changes to review" />}
        {uncommitted && (
          <GitReviewCard
            accent
            expanded={expanded.has('uncommitted')}
            onToggle={() => toggle('uncommitted')}
            headerLeft={
              <>
                <span className="text-xs font-semibold text-fg">Uncommitted changes</span>
                {/* A badge only: conflicts are resolved in the editor. */}
                {uncommitted.conflicted && (
                  <Tooltip text="This file has merge conflicts. Edit the file to fix the marked sections, then commit.">
                  {/* Pill forwards no ref, so Tooltip gets a span. */}
                  <span className="shrink-0">
                    <Pill tone="warning">Conflict</Pill>
                  </span>
                  </Tooltip>
                )}
                <span className="flex-1" />
              </>
            }
            headerRight={uncommitted.binary ? null : (
              <>
                <span className="text-3xs font-mono text-fg-2">+{uncommitted.counts.added}</span>
                <span className="text-3xs font-mono text-fg-2">−{uncommitted.counts.removed}</span>
              </>
            )}
          >
            {uncommitted.binary ? (
              <div className="text-2xs text-fg-muted py-1">This file isn’t plain text or is too big, so line-by-line changes can’t be shown.</div>
            ) : (
              // The only scroll box for the diff (UnifiedDiff renders `fill`). No
              // `overscroll-contain`: it made a dead zone for the timeline's wheel scroll.
              <div className="scroll-mask scroll-box-cap overflow-y-auto">
                <UnifiedDiff oldStr="" newStr="" structuredPatch={uncommitted.hunks} fill />
              </div>
            )}
            {!readOnly && <FileActions uncommitted={uncommitted} busy={busy} onToggle={toggleInclude} onDiscard={onRequestDiscard} />}
          </GitReviewCard>
        )}

        {log.map((entry) => {
          const body = commitDiffs.get(entry.sha);
          return (
            <GitReviewCard
              key={entry.sha}
              expanded={expanded.has(entry.sha)}
              onToggle={() => expandCommit(entry)}
              headerLeft={
                <>
                  <span className="font-mono text-2xs text-fg-muted">{entry.shortSha}</span>
                  <span className="text-xs text-fg-2 truncate flex-1">{entry.subject}</span>
                </>
              }
              headerRight={
                <>
                  {/* No counts (binary, no numstat) rather than a misleading +0/−0. */}
                  {entry.counts && (
                    <>
                      <span className="text-3xs font-mono text-fg-2">+{entry.counts.added}</span>
                      <span className="text-3xs font-mono text-fg-2">−{entry.counts.removed}</span>
                    </>
                  )}
                  <span className="text-2xs text-fg-muted whitespace-nowrap">{formatRelativeTime(entry.authorDate)}</span>
                </>
              }
            >
              {body === 'loading' && <div className="text-2xs text-fg-muted py-1">Loading…</div>}
              {/* A rename-only commit says "moved"; "no changes" is for merge commits. */}
              {body === 'empty' && (
                entry.renamedFrom
                  ? <div className="text-2xs text-fg-muted py-1">Moved from “{entry.renamedFrom}” — no content changes in this commit.</div>
                  : <div className="text-2xs text-fg-muted py-1">No direct changes to this file in this commit.</div>
              )}
              {body && typeof body === 'object' && !Array.isArray(body) && (
                <GitFailure
                  sentence="This commit’s changes couldn’t be loaded."
                  detail={body.error}
                  onRetry={() => loadCommitDiff(entry)}
                />
              )}
              {/* Same single scroll box as the uncommitted card. */}
              {Array.isArray(body) && (
                <div className="scroll-mask scroll-box-cap overflow-y-auto">
                  <UnifiedDiff oldStr="" newStr="" structuredPatch={body} fill />
                </div>
              )}
            </GitReviewCard>
          );
        })}

        {moreFailed && <ErrorState variant="inline" message="Couldn't load more history." onRetry={showMore} />}
        {review?.hasMore && !moreFailed && (
          <Button variant="secondary" size="sm" onClick={showMore}>
            Show more
          </Button>
        )}
      </div>

      {/* A commit takes the whole index (repo-wide), and a clean file's review is read-only. */}
      {(uncommitted || mergeReady) && !readOnly && (
        <div className="shrink-0 border-t border-edge px-2 py-2 bg-inset">
          {/* One error slot, opError first. Retrying a failed revert asks again: it destroys. */}
          {opError ? (
            <div className="mb-1">
              <GitFailure
                sentence={opError.timedOut ? 'The commit was still running after 10 minutes, so it was stopped.' : opSentence(opError.kind, opError.detail)}
                detail={opError.detail}
                onRetry={opError.kind === 'commit' ? () => void commitNow() : toggleInclude}
              />
            </div>
          ) : externalError && uncommitted ? (
            <div className="mb-1">
              <GitFailure
                sentence={uncommitted.inHead ? 'The changes couldn’t be reverted.' : 'The file couldn’t be moved to the trash.'}
                detail={externalError}
                onRetry={() => onRequestDiscard(!uncommitted.inHead)}
              />
            </div>
          ) : null}
          <Textarea
            size="sm"
            rows={2}
            value={message}
            onChange={(e) => setMessage(e.target.value)}
            placeholder="Commit message"
            className="w-full"
          />
          <Button
            size="md"
            variant="primary"
            disabled={!canCommit}
            className="mt-1 w-full"
            onClick={() => void commitNow()}
          >
            {mergeReady ? 'Commit the merge' : `Commit ${stagedCount} staged file${stagedCount === 1 ? '' : 's'}`}
          </Button>
          {/* Why the button is disabled. */}
          {unmerged.length > 0 ? (
            <div className="mt-1 text-2xs text-fg-muted">
              {`Commit is off until these conflicts are resolved and included: ${unmergedNames(unmerged)}.`}
            </div>
          ) : stagedCount === 0 && !mergeReady && (
            <div className="mt-1 text-2xs text-fg-muted">
              Tick “Include in commit” on a change above to choose what gets committed.
            </div>
          )}
        </div>
      )}
    </div>
  );
}
