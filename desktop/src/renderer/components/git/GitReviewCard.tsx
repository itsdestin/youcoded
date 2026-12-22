// The review timeline's expandable card, shared by the uncommitted and commit cards.
import React from 'react';

export function GitReviewCard({
  accent, expanded, onToggle, headerLeft, headerRight, children,
}: {
  /** accent border marks the pinned Uncommitted card */
  accent?: boolean;
  expanded: boolean;
  onToggle: () => void;
  headerLeft: React.ReactNode;
  headerRight?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    // shrink-0 is load-bearing: without it the timeline's flex column compresses cards instead
    // of scrolling. The whole card lights on hover, not just its header.
    <div className={`shrink-0 rounded-lg border ${accent ? 'border-accent' : 'border-edge'} bg-well overflow-hidden stepped-hover has-[>button:hover]:bg-inset`}>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={expanded}
        className="w-full flex items-center gap-2 px-3 py-2 text-left"
      >
        <span className={`text-fg-muted text-3xs transition-transform ${expanded ? 'rotate-90' : ''}`}>▸</span>
        {headerLeft}
        {headerRight}
      </button>
      {expanded && <div className="px-3 pb-3">{children}</div>}
    </div>
  );
}
