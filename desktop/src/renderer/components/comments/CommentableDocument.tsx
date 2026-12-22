// The one layout every commentable viewer (markdown, Word, spreadsheet) shares: the document
// with hoverable highlights, plus the Comments pane beside it when expanded and wide enough.
import { useRef, type ReactNode } from 'react';
import { CommentsMargin } from './CommentsMargin';
import { ReadingHighlights } from './ReadingHighlights';
import { useContainerNarrow } from '../../hooks/use-container-narrow';
import { useRefSourceHighlight } from './use-ref-source-highlight';

// Measures the PANE, not the window: the file drawer is narrow even in a wide window.
const MARGIN_COLLAPSE_PX = 640;

interface Props {
  path: string;
  commentsMode?: 'reading' | 'comments';
  onOpenComments?: (commentId?: string) => void;
  focusThreadId?: string;
  /** build-menu.ts's `data-artifact-source`: 'raw' cites line numbers; 'rendered' and
   *  'sheet' fall back to the quote or the cell. */
  source: 'rendered' | 'raw' | 'sheet';
  /** The content scrolls itself (spreadsheet grid): no outer scroller, column fills the height. */
  fill?: boolean;
  /** Extra classes for the content column (e.g. Word's `.doc-html`). */
  contentClassName?: string;
  /** Forwarded to `useDocComments`: which project's comments to reach. */
  projectRoot?: string;
  /** The document is still being drawn a slice at a time (MarkdownContent `progressive`). */
  loading?: boolean;
  children: ReactNode;
}

export function CommentableDocument({
  path, commentsMode = 'reading', onOpenComments, focusThreadId,
  source, fill = false, contentClassName = '', children, projectRoot, loading = false,
}: Props) {
  const contentRef = useRef<HTMLDivElement>(null);
  const [rootRef, narrow] = useContainerNarrow<HTMLDivElement>(MARGIN_COLLAPSE_PX);
  // Lights an "Ask about this" chip's source text. projectRoot keeps two projects' equal
  // relative paths apart.
  useRefSourceHighlight(contentRef, path, projectRoot);
  // Only the expanded view gets a list beside the document; a narrow pane keeps the hover
  // highlights and no marker rail.
  const wideComments = commentsMode === 'comments' && !narrow;
  const content = (
    <div
      ref={contentRef}
      className={`flex-1 min-w-0 ${fill ? 'h-full' : 'p-4'} ${contentClassName}`}
      data-artifact-viewer
      data-doc-path={path}
      data-artifact-source={source}
      // "Add comment" (build-menu.ts) reads this at click time; without it the comment lands in
      // the loose-file store and two projects' same-named files would share comments.
      data-project-root={projectRoot ?? ''}
      // A big file is drawn in slices: use-quote-marks.ts waits while this is set, or the
      // missing half would mark its comments "text no longer found".
      data-doc-loading={loading ? '' : undefined}
    >
      {children}
    </div>
  );
  const inline = wideComments
    ? null
    // A spreadsheet has no text selection (cells are commented by right-click): no selection menu.
    : <ReadingHighlights containerRef={contentRef} path={path} onOpenComments={onOpenComments ?? (() => {})} selectionMenu={source !== 'sheet'} popoverOnTouch={narrow} projectRoot={projectRoot} />;
  return (
    <div ref={rootRef} className="flex h-full">
      {fill ? (
        <div className="flex-1 min-w-0 h-full flex">{content}{inline}</div>
      ) : (
        <div className="scroll-mask flex-1 min-w-0 overflow-auto">
          {/* A scroller's flex children only stretch to its visible height; this min-h-full row
              keeps the side column the full document height. */}
          <div className="flex min-h-full">{content}{inline}</div>
        </div>
      )}
      {wideComments && <CommentsMargin containerRef={contentRef} path={path} narrow={false} openThreadId={focusThreadId} projectRoot={projectRoot} />}
    </div>
  );
}
