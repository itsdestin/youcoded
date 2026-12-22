// HeadPreview — how a small tile previews a text file, shared by every tile.
// Markdown is shown RENDERED, never raw, by the chat's own renderer.
import React from 'react';
import MarkdownContent from './MarkdownContent';

interface MarkdownProps {
  /** The file head (a few hundred bytes — the caller caps it). */
  text: string;
  /** Shrink factor for the rendered page. 0.6 keeps an h2 legible in a 128px card. */
  scale?: number;
  className?: string;
}

/** Rendered markdown scaled into the tile: aria-hidden, no pointer events, and
 *  `inert` so code blocks' Copy buttons stay out of the tab order. */
export function MarkdownHeadPreview({ text, scale = 0.6, className = '' }: MarkdownProps) {
  // Laid out at 1/scale so it fills the tile once scaled.
  const inverse = `${(100 / scale).toFixed(3)}%`;
  return (
    <div className={`h-full w-full overflow-hidden ${className}`} aria-hidden="true" data-testid="markdown-head-preview">
      <div
        inert
        className="origin-top-left pointer-events-none select-none text-fg text-sm text-left px-2 pt-1.5 [&>:first-child]:mt-0"
        style={{ transform: `scale(${scale})`, width: inverse, height: inverse }}
      >
        <MarkdownContent content={text} preview />
      </div>
    </div>
  );
}

/** First lines in mono, `whitespace-pre`: wrapped code is noise at this size. */
export function MonoHeadPreview({ text, className = '' }: { text: string; className?: string }) {
  return (
    <pre
      aria-hidden="true"
      data-testid="mono-head-preview"
      className={`m-0 h-full w-full overflow-hidden whitespace-pre font-mono text-3xs leading-tight text-fg-dim text-left px-1.5 pt-1 ${className}`}
    >
      {text}
    </pre>
  );
}
