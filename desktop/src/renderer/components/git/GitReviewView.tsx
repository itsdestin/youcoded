// The pushed review sub-view (mockup ledger 10-13, spec section 2). Mirror,
// not gate: everything shown here is a live read of git state; staging is the
// real index; refresh rides git:changed. The standard drawer top bar stays in
// the host — this component starts at the sub-header row.
import { useCallback, useEffect, useRef, useState } from 'react';
import { UnifiedDiff } from '../diff/UnifiedDiff';
import { formatRelativeTime } from '../../utils/format-time';
import { Button, CheckboxMark, Chip, ErrorState, Pill, Textarea, Tooltip } from '../ui';
import { GitReviewCard } from './GitReviewCard';
import type { GitFileReviewResult, GitLogEntry } from '../../../shared/git-types';
import type { StructuredPatchHunk } from '../../../shared/types';

export interface GitReviewViewProps {
  projectRoot: string;
  /** project-root-relative path of the file under review (artifact.path) */
  relPath: string;
  fileName: string;
  onBack: () => void;
  /** open the L3 discard confirm; willTrash = HEAD has no copy, so discard
   *  trashes the file instead of restoring (Task 9 wires the dialog) */
  onRequestDiscard: (willTrash: boolean) => void;
  /** Surfaced by the caller (e.g. a failed discard) in the same error slot as
   *  opError — ONE error surface, not two competing banners (Task 9). */
  externalError?: string | null;
  /** Called at the top of run() so a new git op supersedes a stale external
   *  error (e.g. discardError) instead of leaving it displayed forever. */
  onExternalErrorClear?: () => void;
}

function gitApi(): any {
  return (window as any).claude?.git;
}

/** A failure said the approved way: one plain sentence naming what failed, Try again
 *  inside the box, and git's own words one click away under Details.
 *  WHY (known deviations fixed by existing rules, 2026-10-13): a failed commit diff was
 *  grey text and a failed stage / commit / revert a hand-drawn neutral box, neither with
 *  anything to press. The shape is the approved failed install's (decisions "Failed
 *  install on a detail page", small-fixes-1#SF-1; reference `InstallFailed` in
 *  marketplace/DetailPage.tsx), drawn with ErrorState so the box is the guide's danger
 *  notice. The raw words are never dropped, only folded. */
function GitFailure({ sentence, detail, onRetry }: { sentence: string; detail: string; onRetry: () => void }) {
  return (
    <div className="space-y-2">
      {/* popup-cards-8#Q-1: Details sits inside the error box, everywhere */}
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

export function GitReviewView({
  projectRoot, relPath, fileName, onBack, onRequestDiscard,
  externalError, onExternalErrorClear,
}: GitReviewViewProps) {
  const [review, setReview] = useState<GitFileReviewResult | null>(null);
  const [extraLog, setExtraLog] = useState<GitLogEntry[]>([]);
  // WHY an anchor beside the extra pages (2026-09-16, files.md): after an
  // amend or rebase made OUTSIDE the app, entries in extraLog that no longer
  // exist still counted toward the next page's --skip, so "Show more" silently
  // jumped over the commits in the gap until the review was reopened. The sha
  // that ended page one when the first extra page was fetched is remembered;
  // a refreshed page one that no longer contains it means history was
  // rewritten underneath the pages, and they are dropped so paging restarts
  // from what is really there. An amend of the tip alone leaves that sha in
  // place, so the open pages survive it (their commits are unchanged).
  const [extraAnchor, setExtraAnchor] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(['uncommitted']));
  // Error-message standard: a failed `commitFileDiff` fetch (ok:false, or a
  // rejected promise) must surface the real backend string, never collapse
  // into the same 'empty' state as a genuinely change-free commit.
  const [commitDiffs, setCommitDiffs] = useState<Map<string, StructuredPatchHunk[] | 'loading' | 'empty' | { error: string }>>(new Map());
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  // Which operation failed travels with git's words, so the notice can name it and its
  // Try again can run that operation again (GitFailure's WHY).
  const [opError, setOpError] = useState<{ kind: OpKind; detail: string } | null>(null);
  const aliveRef = useRef(true);

  // Card #134 round 4: a failed read of the review used to leave a header over a blank timeline (first load) or quietly keep stale
  // content. `loadFailed` is set by the NEWEST read only (a later read replaces it) and cleared by any successful read.
  const [loadFailed, setLoadFailed] = useState(false);
  const [moreFailed, setMoreFailed] = useState(false);
  const readSeq = useRef(0);
  // A different file (or project) is a different list: its "Show more" notice must not carry over.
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
    // NOTE: this only re-fetches ON a `git:changed` event — it does not itself
    // register the `git:watch` subscription that produces those events. That
    // registration lives in the host footer's useGitFileStatus hook, so this
    // view's live refresh depends on the host keeping that subscription alive.
    const off = gitApi()?.onChanged?.(() => refresh()) ?? (() => {});
    return () => { aliveRef.current = false; off(); };
  }, [refresh]);

  const toggle = (key: string) => setExpanded((prev) => {
    const next = new Set(prev);
    if (next.has(key)) next.delete(key); else next.add(key);
    return next;
  });

  const expandCommit = (entry: GitLogEntry) => {
    toggle(entry.sha);
    if (!commitDiffs.has(entry.sha)) loadCommitDiff(entry);
  };

  // Split out of expandCommit so a failed fetch's Try again can ask again without
  // folding the card shut (GitFailure's WHY). Same request, same states.
  const loadCommitDiff = (entry: GitLogEntry) => {
    const sha = entry.sha;
    {
      setCommitDiffs((m) => new Map(m).set(sha, 'loading'));
      // WHY entry.pathAtCommit not relPath: git log --follow tracks renames,
      // so a commit before the file's rename lived at a different path —
      // asking git show with the CURRENT path returns an empty diff for
      // those commits (the bug this fixes). Pass the historical name, and
      // for the rename commit itself also pass renamedFrom so the main
      // process can pair the rename with -M instead of rendering the
      // add-side full-file wall.
      gitApi()?.commitFileDiff?.(projectRoot, sha, entry.pathAtCommit ?? relPath, entry.renamedFrom)
        .then((d: { ok: boolean; hunks: StructuredPatchHunk[]; error?: string }) => {
          if (!aliveRef.current) return;
          // ok:false is a real backend failure, not "no changes" — surface it.
          if (!d.ok) { setCommitDiffs((m) => new Map(m).set(sha, { error: d.error ?? 'git show failed' })); return; }
          setCommitDiffs((m) => new Map(m).set(sha, d.hunks.length > 0 ? d.hunks : 'empty'));
        })
        .catch((e: unknown) => {
          if (aliveRef.current) {
            setCommitDiffs((m) => new Map(m).set(sha, { error: e instanceof Error ? e.message : String(e) }));
          }
        });
    }
  };

  // WHY dedupe-by-sha instead of clearing extraLog on refresh: refresh() rides
  // EVERY git:changed event — including this view's own stage/unstage/commit
  // ops, where the older pages the user opened via "Show more" are still
  // valid. Clearing there would collapse their scrolled-open history on every
  // checkbox tick. Deduping keeps shown commits stable AND stops the same sha
  // rendering twice (duplicate React key) when a refreshed page one overlaps
  // commits already sitting in extraLog.
  const reviewLog = review?.log ?? [];
  const pageOneShas = new Set(reviewLog.map((e) => e.sha));
  // Rewrite detection — see extraAnchor's WHY. Computed during render so the
  // very refresh that revealed the rewrite already shows the honest list.
  const rewritten = extraAnchor !== null && reviewLog.length > 0 && !pageOneShas.has(extraAnchor);
  useEffect(() => {
    if (rewritten) { setExtraLog([]); setExtraAnchor(null); }
  }, [rewritten]);
  const log = [...reviewLog, ...(rewritten ? [] : extraLog.filter((e) => !pageOneShas.has(e.sha)))];

  const showMore = () => {
    // WHY log.length (the DEDUPED visible count), not the raw array-length
    // sum: after a refresh overlap the raw sum double-counts shas, and an
    // overcounted --skip silently drops the commits in the gap.
    const skip = log.length;
    if (extraAnchor === null && reviewLog.length > 0) setExtraAnchor(reviewLog[reviewLog.length - 1].sha);
    setMoreFailed(false);
    Promise.resolve(gitApi()?.fileReview?.(projectRoot, relPath, { logSkip: skip }))
      .then((r: GitFileReviewResult) => {
        if (aliveRef.current && !r?.ok) { console.warn('[git-review] show more refused:', (r as { error?: unknown } | null)?.error); setMoreFailed(true); return; }
        if (aliveRef.current && r?.ok) {
          // Same dedupe on append: a page fetched twice (double-click, or the
          // log shifting under us) must not stack the same commit again.
          setExtraLog((prev) => {
            const have = new Set(prev.map((e) => e.sha));
            return [...prev, ...r.log.filter((e) => !have.has(e.sha))];
          });
          setReview((prev) => (prev ? { ...prev, hasMore: r.hasMore } : prev));
        }
      })
      .catch((e: unknown) => { if (aliveRef.current) { console.warn('[git-review] show more failed:', e); setMoreFailed(true); } });
  };

  const run = async (kind: OpKind, op: () => Promise<{ ok: boolean; error?: string }>) => {
    // Serialize git ops: without this guard, a second run() while one is
    // in-flight wipes the first's opError and re-enables mid-op (the commit
    // button already checked `busy` via canCommit, but stage/unstage didn't).
    if (busy) return false;
    setBusy(true);
    setOpError(null);
    // A new op (stage/unstage/commit) supersedes any stale externally-surfaced
    // error (e.g. a prior failed discard) — one error surface, not a leftover.
    onExternalErrorClear?.();
    try {
      const r = await op();
      // Real stderr passthrough (error-message standard) — never a guessed cause.
      if (!r.ok) setOpError({ kind, detail: r.error ?? '' });
      else refresh();
      return r.ok;
    } finally { setBusy(false); }
  };

  const stagedCount = review?.stagedCount ?? 0;
  const canCommit = !busy && stagedCount > 0 && message.trim().length > 0;
  const uncommitted = review?.uncommitted ?? null;

  // The two operations as named handlers, so a failed one's Try again runs exactly what the
  // tick box or the Commit button runs, with what is on screen now (the current message).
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
      {/* sub-header BENEATH the standard drawer top bar (ledger 10, locked) */}
      <div className="flex items-center gap-1.5 px-2 py-1.5 border-b border-edge-dim bg-well shrink-0">
        <Tooltip text="Back to file view">
        {/* WHY the shared Button (known deviations fixed by existing rules, 2026-10-13): the
            back arrow hand-set its own corners (rounded-md) and hover border; the guide takes
            control corners from the theme through the shared piece. Same icon + ghost recipe
            as the popup ✕ (ui/CloseButton.tsx). */}
        <Button variant="ghost" size="icon" onClick={onBack} aria-label="Back to file view" className="shrink-0">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round">
            <path d="M19 12H5M11 18l-6-6 6-6" />
          </svg>
        </Button>
        </Tooltip>
        <span className="text-xs font-medium text-fg-2 truncate">Reviewing changes for “{fileName}”</span>
        <div className="flex-1" />
        {review?.branch && (
          // WHY the shared Chip (same fix): the branch is one fact, and the guide's piece for
          // "a fact in a chip row" is Chip (Marketplace detail's fact chips). It hand-set
          // rounded-md and its own padding before. Chip owns its type, so the old font-mono
          // goes (lint:design no-restyle).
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
        {/* First read failed and nothing is on screen: the area says so. An older review still on screen gets the thin strip instead
            (sentence + Try again; the reason is in the console). Both clear on the next successful read. */}
        {loadFailed && !review && (
          <ErrorState variant="inline" message="Couldn't load this file's changes." onRetry={refresh} />
        )}
        {loadFailed && !!review && (
          <ErrorState variant="inline" message="Couldn't refresh this file's changes, so what's shown may be out of date." onRetry={refresh} />
        )}
        {uncommitted && (
          <GitReviewCard
            accent
            expanded={expanded.has('uncommitted')}
            onToggle={() => toggle('uncommitted')}
            headerLeft={
              <>
                <span className="text-xs font-semibold text-fg">Uncommitted changes</span>
                {/* Honest mid-merge marker (2026-07-22 bug: conflicted files
                    read as clean). Viewing only — resolution happens in the
                    editor/terminal, so this is a badge, not a workflow. WHY
                    the shared Pill, not a hand-rolled coloured-word badge
                    (guide: a status label is a small tinted pill, normal
                    case, and the colour lives in the tint, never the word). */}
                {uncommitted.conflicted && (
                  <Tooltip text="This file has merge conflicts. Edit the file to fix the marked sections, then commit.">
                  {/* Tooltip clones a real DOM node, and Pill doesn't forward
                      a ref — the wrapping span is that node. */}
                  <span className="shrink-0">
                    <Pill tone="warning">Conflict</Pill>
                  </span>
                  </Tooltip>
                )}
                <span className="flex-1" />
              </>
            }
            headerRight={
              <>
                {/* Normal words (small-fixes-3#SF3-10). */}
                <span className="text-3xs font-mono text-fg-2">+{uncommitted.counts.added}</span>
                <span className="text-3xs font-mono text-fg-2">−{uncommitted.counts.removed}</span>
              </>
            }
          >
            {uncommitted.binary ? (
              <div className="text-2xs text-fg-muted py-1">Binary or oversized file — no line diff.</div>
            ) : (
              // This box is the SOLE scroll surface for the diff text: it caps
              // at 45vh and scrolls, while UnifiedDiff renders full-height via
              // `fill` (its own 15-line cap + "Expand" button would otherwise
              // stack a second, redundant scrollbar inside this one). No
              // `overscroll-contain` — trapping the wheel here created a
              // dead-zone where hovering a diff blocked the outer timeline from
              // scrolling; letting it chain lets a long list of expanded
              // commits and each diff's own text both scroll naturally.
              // UnifiedDiff frames itself (rounded-sm border-edge), so this box
              // adds only the height cap, no second border. The action row
              // below stays a sibling of this div, not a child, so it's always
              // visible.
              <div className="scroll-mask scroll-box-cap overflow-y-auto">
                <UnifiedDiff oldStr="" newStr="" structuredPatch={uncommitted.hunks} fill />
              </div>
            )}
            <div className="flex items-center gap-1.5 mt-2">
              {/* Legible mirror (owner decision 2026-07-23): the checkbox used
                  to hide behind !uncommitted.untracked, so a brand-new file
                  had no way to be included in a commit from this view. The
                  backend already handles it — staging an untracked file is a
                  plain `git add`, and the mirror refresh flips the card to
                  staged like any other file. */}
              <Tooltip text={uncommitted.conflicted ? 'Resolve the conflict before committing this file' : ''}>
              {/* WHY role="checkbox" and the shared CheckboxMark (known deviations fixed by
                  existing rules, 2026-10-13): the tick box was a hand-drawn SVG square, which
                  turns into a circle on a big-radius theme and reads as a radio. The guide's
                  piece for ticking items is the checkbox; this whole line is the button, so it
                  carries the mark without a button of its own — the filter menus' rows
                  (StatusBar theme cycle, Resume's menus) do the same. */}
              <button
                type="button"
                role="checkbox"
                aria-checked={uncommitted.staged}
                // WHY conflicted disables this (PR #304 review advisory):
                // `git add` on an unmerged file marks the conflict RESOLVED
                // with the <<<<<<< markers staged as content — a non-technical
                // user could then commit the markers, and unstaging cannot
                // restore the unmerged state. Viewing stays; staging waits
                // until the conflict is edited away (the mirror refresh flips
                // this back automatically once the file is no longer unmerged).
                disabled={busy || uncommitted.conflicted}
                onClick={toggleInclude}
                className="flex items-center gap-1.5 text-2xs text-fg-2 hover:text-fg transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              >
                <CheckboxMark checked={uncommitted.staged} />
                Include in commit
              </button>
              </Tooltip>
              <div className="flex-1" />
              {/* WHY outlined (guide: secondary actions are outlined, never
                  bare text): was a hand-rolled text-destructive-fg button. */}
              <Button variant="danger-outline" size="sm" onClick={() => onRequestDiscard(!uncommitted.inHead)}>
                Revert changes…
              </Button>
            </div>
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
                  {/* Same +N/−N glyphs as the uncommitted card's headerRight —
                      null (binary, or a chunk with no numstat line) shows no
                      count at all rather than a misleading +0/−0. */}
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
              {/* A rename-only commit (renamedFrom set) with no content change is an
                  honest "moved" state, not the generic "no changes" line — that
                  copy stays reserved for the merge-commit case (no name-status
                  line at all, entry.renamedFrom undefined). */}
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
              {/* Same single-scroll-surface wrapper as the uncommitted card
                  above — see the WHY comment there. */}
              {Array.isArray(body) && (
                <div className="scroll-mask scroll-box-cap overflow-y-auto">
                  <UnifiedDiff oldStr="" newStr="" structuredPatch={body} fill />
                </div>
              )}
            </GitReviewCard>
          );
        })}

        {/* WHY outlined (guide: secondary actions are outlined, never bare
            text — "Show more" is named explicitly): was a hand-rolled
            text-fg-muted button. */}
        {moreFailed && <ErrorState variant="inline" message="Couldn't load more history." onRetry={showMore} />}
        {review?.hasMore && !moreFailed && (
          <Button variant="secondary" size="sm" onClick={showMore}>
            Show more
          </Button>
        )}
      </div>

      {/* composer (ledger 13): counts staged files REPO-WIDE — a commit always
          commits the whole index, including files the agent staged meanwhile.
          WHY conditional on uncommitted: a clean file's review is read-only, so
          no commit affordance should appear. */}
      {uncommitted && (
        <div className="shrink-0 border-t border-edge px-2 py-2 bg-inset">
          {/* ONE error slot, opError first (Task 9). An external error is a failed revert,
              and its Try again opens the same confirm Revert changes… opens — the revert
              is destructive, so trying again still asks first. */}
          {opError ? (
            <div className="mb-1">
              <GitFailure
                sentence={OP_FAILED[opError.kind]}
                detail={opError.detail}
                onRetry={opError.kind === 'commit' ? () => void commitNow() : toggleInclude}
              />
            </div>
          ) : externalError ? (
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
            {`Commit ${stagedCount} staged file${stagedCount === 1 ? '' : 's'}`}
          </Button>
          {/* Empty-cart hint (owner decision 2026-07-23): the commit button is
              disabled whenever nothing is staged, but that gave no clue WHY —
              this line only shows up in that state. */}
          {stagedCount === 0 && (
            <div className="mt-1 text-2xs text-fg-muted">
              Tick “Include in commit” on a change above to choose what gets committed.
            </div>
          )}
        </div>
      )}
    </div>
  );
}
