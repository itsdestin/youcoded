// The fact-chip row shared by detail pages and the Marketplace / library cards.
import React from 'react';
import { Chip } from '../ui';
import { MIN_VOTES_FOR_PCT, ThumbIcon, thumbsSummary } from './FeedbackSection';
import './DetailPage.css';

/** One line scrolling sideways. No wheel translation: it would trap the popup's own scroll. */
export function ChipRow({ children }: { children: React.ReactNode }) {
  // The app's CSS scroll fade; no per-card state or listeners.
  return (
    // py-1/-my-1: a scroller clips vertically too, cutting borders at 1.5× scale. shrink-0 so chips
    // never squeeze. Pinned by tests/marketplace-detail-shell.test.ts.
    <div data-detail-chips
      className="scroll-mask-x scroll-mask--chips flex-1 min-w-0 flex items-center gap-1.5 flex-nowrap overflow-x-auto py-1 -my-1 [&>*]:shrink-0">
      {children}
    </div>
  );
}

export function CountChip({ n, word }: { n: number; word: string }) {
  return (
    <Chip>
      <span className="font-medium text-fg">{n.toLocaleString()}</span>
      {n === 1 ? word : `${word}s`}
    </Chip>
  );
}

/** Raw count below MIN_VOTES_FOR_PCT. Chip, so it matches its neighbours' height. */
export function ThumbsChip({ up, down }: { up?: number; down?: number }) {
  const s = thumbsSummary(up, down);
  if (!s) return null;
  const low = s.total < MIN_VOTES_FOR_PCT;
  return (
    <Chip title={low ? `${s.up} of ${s.total} found it helpful` : `${s.pct}% of ${s.total.toLocaleString()} people found it helpful`}>
      <span className="inline-flex text-fg-dim"><ThumbIcon /></span>
      {low ? s.up : `${s.pct}%`}
    </Chip>
  );
}

