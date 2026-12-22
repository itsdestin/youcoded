// Horizontal rail. Transparent container, so only cards composite against the wallpaper.

import React, { useRef } from "react";

interface Props {
  title: string;
  description?: string;
  onSeeAll?(): void;
  children: React.ReactNode;
}

// The app's one scroll fade, horizontal (a mask, so the wallpaper shows through): without it
// a cut-off card gives no sign there is more.

export default function MarketplaceRail({ title, description, onSeeAll, children }: Props) {
  const scrollRef = useRef<HTMLDivElement>(null);

  const scrollBy = (dir: 1 | -1) => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollBy({ left: dir * Math.round(el.clientWidth * 0.8), behavior: "smooth" });
  };

  return (
    <section className="flex flex-col gap-2" role="region" aria-label={title}>
      <header className="flex items-baseline justify-between gap-3 px-1">
        <div className="min-w-0">
          <h3 className="text-base font-medium text-fg">{title}</h3>
          {description && <p className="text-xs text-fg-dim truncate">{description}</p>}
        </div>
        {onSeeAll && (
          <button
            type="button"
            onClick={onSeeAll}
            className="text-sm text-fg-2 hover:text-fg shrink-0"
          >
            See all →
          </button>
        )}
      </header>
      <div className="relative group">
        <div
          ref={scrollRef}
          role="list"
          // overflow-x makes the rail clip shadows, so `.mp-rail-scroll` (plain CSS in globals.css)
          // tightens them; a Tailwind shadow class resolves invalid here. -mx/px pull the scroller to the
          // screen edge, and scroll-px keeps snap-start from undoing that padding.
          className="mp-rail-scroll scroll-mask-x flex gap-3 overflow-x-auto scroll-smooth pt-2 pb-4 snap-x snap-mandatory
                     -mx-3 sm:-mx-4 px-3 sm:px-4 scroll-px-3 sm:scroll-px-4
                     [scrollbar-width:none] [&::-webkit-scrollbar]:hidden
                     [&>*]:snap-start [&>*]:shrink-0 [&>*]:w-[min(220px,70vw)] sm:[&>*]:w-[min(280px,85vw)]"
        >
          {children}
        </div>
        {/* Desktop only. */}
        <button
          type="button"
          aria-label="Scroll left"
          onClick={() => scrollBy(-1)}
          className="hidden md:flex absolute left-0 top-1/2 -translate-y-1/2 w-9 h-9 items-center justify-center rounded-full layer-surface opacity-0 group-hover:opacity-100 transition-opacity"
        >
          ←
        </button>
        <button
          type="button"
          aria-label="Scroll right"
          onClick={() => scrollBy(1)}
          className="hidden md:flex absolute right-0 top-1/2 -translate-y-1/2 w-9 h-9 items-center justify-center rounded-full layer-surface opacity-0 group-hover:opacity-100 transition-opacity"
        >
          →
        </button>
      </div>
    </section>
  );
}
