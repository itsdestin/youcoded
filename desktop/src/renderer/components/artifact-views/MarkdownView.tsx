// MarkdownView is fully controlled: ActiveArtifactView owns editing and draft, so the
// conflict banner can see the draft.
import { useEffect, useRef, useState, type ChangeEvent } from 'react';
import MarkdownContent from '../MarkdownContent';
import { PROGRESSIVE_MIN_CHARS } from '../markdown-blocks';
import { requestFindRewalk } from './artifact-find-bridge';
import type { ArtifactViewProps } from './types';
import { setTaskChecked } from './task-list';
// Comment highlights and pane are shared with the Word and spreadsheet viewers; skipped in
// edit mode (nothing to anchor to).
import { CommentableDocument } from '../comments/CommentableDocument';

/** Plain text is drawn this much per animation frame once a file is big (see ProgressiveText). */
const TEXT_SLICE_CHARS = 64_000;

/**
 * A plain-text file as one <pre>, drawn a slice at a time when it is big.
 * A big one is built in slices: up to 12 MB in one step freezes the window. The slices are
 * text nodes inside the SAME <pre>, cut at line ends, so selection and copy see the whole file.
 */
function ProgressiveText({ text, onDone }: { text: string; onDone: (done: boolean) => void }) {
  const [end, setEnd] = useState(() => sliceEnd(text, 0));
  const done = end >= text.length;
  useEffect(() => {
    onDone(done);
    if (done) return;
    // rAF, not a timer: one slice per frame, and nothing at all while the window is hidden.
    const id = requestAnimationFrame(() => setEnd((e) => sliceEnd(text, e)));
    return () => cancelAnimationFrame(id);
  }, [text, end, done, onDone]);
  const slices: string[] = [];
  for (let at = 0, next = sliceEnd(text, 0); at < Math.min(end, text.length); at = next, next = sliceEnd(text, at)) {
    slices.push(text.slice(at, next));
    if (next >= end) break;
  }
  return <pre className="font-mono text-sm whitespace-pre-wrap">{slices}</pre>;
}

/** Where the slice starting at `from` ends: about TEXT_SLICE_CHARS later, at the end of a line. */
function sliceEnd(text: string, from: number): number {
  const target = from + TEXT_SLICE_CHARS;
  if (target >= text.length) return text.length;
  const nl = text.indexOf('\n', target);
  return nl === -1 ? text.length : nl + 1;
}

// Edit/Save/Cancel live in the host's header; this view renders no buttons of its own.
export function MarkdownView({
  path, content,
  editing = false, draft = '', onDraftChange,
  commentsMode = 'reading', onOpenComments, focusThreadId, projectRoot, onToggleTask,
}: ArtifactViewProps) {
  const bodyRef = useRef<HTMLDivElement>(null);
  // How a big file is drawn, decided once per text: sliced or whole; Find and highlights wait
  // for `done`. Keyed by the text and cleared on Edit, or a stale "done" would run highlights
  // on a half-refilled page.
  const [view, setView] = useState<{ content: string | null; slice: boolean; done: boolean }>({ content: null, slice: false, done: false });
  // The last text this view fully showed, and for which file.
  const lastShown = useRef<{ path: string; content: string } | null>(null);
  useEffect(() => { if (editing) setView({ content: null, slice: false, done: false }); }, [editing]);
  const big = content !== null && content.length > PROGRESSIVE_MIN_CHARS;
  // A file already on screen whose text changed (the assistant editing it) is drawn whole, so
  // the page keeps its height and scroll position.
  const sliceNow = big && !(lastShown.current && lastShown.current.path === path && lastShown.current.content !== content);
  const cur = view.content === content ? view : { content, slice: sliceNow, done: !sliceNow };
  if (view.content !== content && content !== null && !editing) setView(cur);
  useEffect(() => { if (content !== null && !editing && !cur.slice) lastShown.current = { path, content }; });
  // The renderer draws task-list checkboxes disabled. When the file can be saved, enable them;
  // a tick edits the matching `[ ]` and saves through the host's changed-on-disk check.
  const isMd = path.endsWith('.md') || path.endsWith('.markdown');
  const tickable = !!onToggleTask && !editing && isMd && content !== null;
  useEffect(() => {
    if (!tickable) return;
    bodyRef.current?.querySelectorAll<HTMLInputElement>('input[type="checkbox"][disabled]').forEach((el) => {
      el.disabled = false;
      el.style.cursor = 'pointer';
    });
  });
  const onTick = (e: ChangeEvent<HTMLDivElement>) => {
    const t = e.target as HTMLElement;
    if (!tickable || !(t instanceof HTMLInputElement) || t.type !== 'checkbox') return;
    const boxes = Array.from(bodyRef.current?.querySelectorAll('input[type="checkbox"]') ?? []);
    const next = setTaskChecked(content as string, boxes.indexOf(t), t.checked);
    if (next !== null) onToggleTask?.(next);
  };
  if (content === null) {
    // Loading / missing / read-error are rendered by ActiveArtifactView.
    return null;
  }

  if (editing) {
    return (
      <div className="flex flex-col h-full">
        <textarea
          // Edit means "I want to type": without focus the next keys go nowhere.
          autoFocus
          value={draft}
          onChange={(e) => onDraftChange?.(e.target.value)}
          // build-menu.ts finds this class to offer a right-click menu (Electron has none by default).
          className="artifact-edit-textarea flex-1 w-full p-3 bg-inset text-fg font-mono text-sm resize-none focus:outline-none"
          // Soft-keyboard hints.
          inputMode="text"
          enterKeyHint="enter"
        />
      </div>
    );
  }

  const isMarkdown = path.endsWith('.md') || path.endsWith('.markdown');
  const loading = cur.slice && !cur.done;
  const onDone = (done: boolean) => {
    if (!done) return;
    lastShown.current = { path, content };
    if (cur.done) return;
    setView((v) => (v.content === content ? { ...v, done: true } : v));
    // A search already typed re-counts against the whole file (ContentFindBar's rewalk).
    requestFindRewalk();
  };
  return (
    <CommentableDocument
      path={path}
      commentsMode={commentsMode}
      onOpenComments={onOpenComments}
      focusThreadId={focusThreadId}
      projectRoot={projectRoot}
      // Rendered prose has no source line numbers, so only plain text is 'raw' (line citing).
      source={isMarkdown ? 'rendered' : 'raw'}
      loading={loading}
    >
      {/* key={content}: comment highlights wrap the text nodes React rendered, so patching them
          on a file change doubles words or crashes. Keying rebuilds, and highlights re-apply. */}
      {isMarkdown
        ? <div ref={bodyRef} onChange={onTick}><MarkdownContent key={content} content={content} progressive={cur.slice} onProgressive={cur.slice ? onDone : undefined} /></div>
        : cur.slice
          ? <ProgressiveText key={content} text={content} onDone={onDone} />
          : <pre key={content} className="font-mono text-sm whitespace-pre-wrap">{content}</pre>}
    </CommentableDocument>
  );
}
