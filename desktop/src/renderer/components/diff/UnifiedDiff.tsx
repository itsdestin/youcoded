// The ONE line-diff renderer (tool cards, artifact conflict diff, git review). Deliberate:
// - Row tints and red/green bars are theme-INDEPENDENT (pastel text washed out on some themes).
// - One gutter, as Claude Code draws it: old-file number on deleted rows, new-file otherwise.
// - calc() gutter width: under border-box a bare `Nch` includes padding and wraps "12".
import React, { useMemo, useRef, useState } from 'react';
import { canDiffInline, diffRowsFromStrings, type DiffRow } from './diff-rows';
import { useDiffJob } from './use-diff-job';
import { ErrorState, LoadingState } from '../ui/states';
export { diffRowsFromStrings } from './diff-rows';
export type { DiffRow } from './diff-rows';
import type { StructuredPatchHunk } from '../../../shared/types';
import { useExpandAllToggle, getInitialExpanded } from '../../hooks/useExpandAllToggle';
import { useChunkedReveal } from '../../hooks/use-chunked-reveal';

const DIFF_PREVIEW_LINES = 15;

// The border is on a separate frame: the expanded box's scroll fade is a mask and would fade it.
const DIFF_BOX_BASE = 'text-xs font-mono';
const DIFF_FRAME = 'rounded-sm border border-edge overflow-hidden';

// 200, not the lists' 50: a diff line is far fewer DOM nodes than a list card.
// ToolBody's ReadView uses it too.
export const FILE_BOX_CHUNK = 200;

// `fill` mode has no handle on the host's scroller, so it observes against the viewport (null
// root); the sentinel still only reveals when actually visible.
const NO_ROOT: React.RefObject<HTMLElement | null> = { current: null };

/** Walk a Claude Code structuredPatch hunk into DiffRows with ABSOLUTE file
 * line numbers. Context advances both counters; '-' only old; '+' only new. */
export function rowsFromHunk(hunk: StructuredPatchHunk): DiffRow[] {
  const rows: DiffRow[] = [];
  let oldN = hunk.oldStart;
  let newN = hunk.newStart;
  for (const raw of hunk.lines) {
    const prefix = raw.charAt(0);
    const text = raw.slice(1);
    if (prefix === '-') {
      rows.push({ kind: 'del', oldN, text });
      oldN++;
    } else if (prefix === '+') {
      rows.push({ kind: 'add', newN, text });
      newN++;
    } else {
      rows.push({ kind: 'ctx', oldN, newN, text });
      oldN++;
      newN++;
    }
  }
  return rows;
}

export function UnifiedDiff({
  oldStr,
  newStr,
  structuredPatch,
  fill,
  placeUnknown = false,
  bare = false,
  drawText,
}: {
  oldStr: string;
  newStr: string;
  structuredPatch?: StructuredPatchHunk[];
  /** The host has its own scroll box (git review): drop the preview, cap and button so the host is the only
   *  scroll surface. Rows still arrive a chunk at a time. */
  fill?: boolean;
  /** Where in the file these lines sit is not known: no line numbers, which would be made up. */
  placeUnknown?: boolean;
  /** The host already draws the box: no frame, and the row tint alone marks a change. */
  bare?: boolean;
  /** Colours a line's text; every character must stay. */
  drawText?: (text: string) => React.ReactNode;
}) {
  // Only small comparisons run here; large ones run off-thread, even while collapsed.
  const background = !(structuredPatch && structuredPatch.length > 0) && !canDiffInline(oldStr, newStr);
  const job = useDiffJob(oldStr, newStr, background);
  const { rows, hunkBoundaries, maxLineNum } = useMemo(() => {
    if (structuredPatch && structuredPatch.length > 0) {
      const out: DiffRow[] = [];
      const boundaries = new Set<number>();
      let max = 0;
      structuredPatch.forEach((hunk, i) => {
        if (i > 0) boundaries.add(out.length);
        const hunkRows = rowsFromHunk(hunk);
        out.push(...hunkRows);
        max = Math.max(max, hunk.oldStart + hunk.oldLines, hunk.newStart + hunk.newLines);
      });
      return { rows: out, hunkBoundaries: boundaries, maxLineNum: max };
    }
    const fallback = background ? job.rows ?? [] : diffRowsFromStrings(oldStr, newStr);
    // Numbers come from the rows, so large inputs aren't split again here just for a gutter.
    let oldLines = 0;
    let newLines = 0;
    for (const row of fallback) {
      if (row.kind !== 'add') oldLines = Math.max(oldLines, row.oldN);
      if (row.kind !== 'del') newLines = Math.max(newLines, row.newN);
    }
    // A trailing newline counts as one more line for gutter width.
    const max = Math.max(1, oldLines + (oldStr.endsWith('\n') ? 1 : 0), newLines + (newStr.endsWith('\n') ? 1 : 0));
    return { rows: fallback, hunkBoundaries: new Set<number>(), maxLineNum: max };
  }, [oldStr, newStr, structuredPatch, background, job.rows]);

  const total = rows.length;
  const [open, setOpen] = useState(() => getInitialExpanded());
  useExpandAllToggle(() => setOpen(true), () => setOpen(false));
  // `fill`: no internal cap, no button.
  const overflow = !fill && total > DIFF_PREVIEW_LINES;
  const expanded = overflow && open;
  const boxRef = useRef<HTMLDivElement>(null);
  // Collapsed draws only a slice, expanded fills a capped scroller a chunk at a time, so a huge
  // edit never draws every row. Off-screen unload is the chat's entry folding: don't add an
  // observer that shrinks the window, it would fight the fold and lose the user's place.
  const reveal = useChunkedReveal(rows, {
    resetKey: fill ? 'fill' : expanded ? 'expanded' : 'collapsed',
    rootRef: fill ? NO_ROOT : boxRef,
    active: fill || expanded,
    chunk: FILE_BOX_CHUNK,
  });
  // Slices start at 0, so `idx` matches hunkBoundaries.
  const drawn = fill || expanded ? reveal.visible : overflow ? rows.slice(0, DIFF_PREVIEW_LINES) : rows;
  const showSentinel = (fill || expanded) && reveal.hasMore;

  if (job.loading) return <div className={DIFF_FRAME}><div className="p-2"><LoadingState what="comparison" /></div></div>;
  if (job.error) return <ErrorState message={job.error} onRetry={job.retry} />;

  const gutterWidth = Math.max(2, String(maxLineNum).length);
  const gutterCh = placeUnknown ? '0.5rem' : `calc(${gutterWidth}ch + 0.75rem)`;

  return (
    <>
      <div className={bare ? undefined : DIFF_FRAME}>
      <div
        ref={boxRef}
        // Only the expanded box scrolls; collapsed and fill draw exactly what fits.
        className={expanded ? `${DIFF_BOX_BASE} scroll-mask-y overflow-auto scroll-box-cap` : DIFF_BOX_BASE}
      >
        {drawn.map((row, idx) => {
          const showSeparator = hunkBoundaries.has(idx);
          const lineNum = placeUnknown ? '' : row.kind === 'del' ? String(row.oldN) : String(row.newN);
          const rowClass = bare
            ? row.kind === 'del' ? 'ask-diff-del' : row.kind === 'add' ? 'ask-diff-add' : ''
            : row.kind === 'del'
              ? 'bg-red-400/10 border-l-[3px] border-red-500'
              : row.kind === 'add'
                ? 'bg-green-400/10 border-l-[3px] border-green-400'
                : 'border-l-[3px] border-transparent';
          const glyph = row.kind === 'del' ? '−' : row.kind === 'add' ? '+' : ' ';
          // Status colour stays in the tint and bar, never the text.
          const glyphClass = row.kind === 'ctx' ? 'text-fg-muted' : 'text-fg-2 font-bold';
          const textClass = row.kind === 'ctx' ? 'text-fg-dim' : 'text-fg';
          return (
            <React.Fragment key={idx}>
              {showSeparator && (
                <div className="flex items-center text-fg-muted text-3xs border-y border-edge-dim bg-inset/40 select-none">
                  <span className="px-2 py-0.5">⋯</span>
                </div>
              )}
              <div className={`flex items-start ${rowClass}`}>
                <span
                  className="text-right px-1.5 py-0.5 text-fg-muted select-none shrink-0 whitespace-nowrap"
                  style={{ width: gutterCh }}
                >
                  {lineNum}
                </span>
                <span className={`w-4 select-none shrink-0 ${glyphClass}`}>{glyph}</span>
                <span className={`py-0.5 pr-2 whitespace-pre-wrap [overflow-wrap:anywhere] min-w-0 flex-1 ${textClass}`}>{row.text ? drawText?.(row.text) ?? row.text : ' '}</span>
              </div>
            </React.Fragment>
          );
        })}
        {showSentinel && <div ref={reveal.sentinelRef} data-reveal-sentinel className="h-px" aria-hidden />}
      </div>
      </div>
      {overflow && (
        <button
          onClick={() => setOpen(o => !o)}
          className="coarse-hit mt-1 text-xs text-fg-muted hover:text-fg-2"
        >
          {/* Same wording as CollapsibleBlock (ToolBody.tsx). */}
          {open ? 'Show less' : `Show ${total - DIFF_PREVIEW_LINES} more lines`}
        </button>
      )}
    </>
  );
}
