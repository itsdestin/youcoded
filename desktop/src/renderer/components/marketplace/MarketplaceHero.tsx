// Rotating featured slots: auto-advance (off under reduced motion), swipe and dots.

import React, { useEffect, useRef, useState } from "react";
import type { FeaturedHeroSlot, SkillEntry } from "../../../shared/types";
import { Button } from "../ui";

const ROTATION_MS = 6000;
// Below this a touch is a tap.
const SWIPE_THRESHOLD_PX = 40;

interface Props {
  slots: FeaturedHeroSlot[];
  lookup(id: string): SkillEntry | undefined;
  onOpen(id: string): void;
}

export default function MarketplaceHero({ slots, lookup, onOpen }: Props) {
  const [index, setIndex] = useState(0);
  const reduceMotion = typeof window !== "undefined" &&
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

  // setTimeout keyed on `index`, so any manual change restarts the clock.
  useEffect(() => {
    if (slots.length <= 1 || reduceMotion) return;
    const id = window.setTimeout(() => setIndex((i) => (i + 1) % slots.length), ROTATION_MS);
    return () => window.clearTimeout(id);
  }, [slots.length, reduceMotion, index]);

  const touchStartXRef = useRef<number | null>(null);
  const handleTouchStart = (e: React.TouchEvent) => {
    touchStartXRef.current = e.touches[0]?.clientX ?? null;
  };
  const handleTouchEnd = (e: React.TouchEvent) => {
    const startX = touchStartXRef.current;
    touchStartXRef.current = null;
    if (startX === null || slots.length <= 1) return;
    const endX = e.changedTouches[0]?.clientX ?? startX;
    const dx = endX - startX;
    if (Math.abs(dx) < SWIPE_THRESHOLD_PX) return;
    setIndex((i) =>
      dx < 0 ? (i + 1) % slots.length : (i - 1 + slots.length) % slots.length,
    );
  };

  if (slots.length === 0) return null;
  const slot = slots[Math.min(index, slots.length - 1)];
  const entry = lookup(slot.id);

  return (
    <section
      role="region"
      aria-label="Featured"
      className="layer-surface relative overflow-hidden min-h-[110px] sm:min-h-[180px] p-4 sm:p-6 flex flex-col justify-end gap-2 touch-pan-y select-none"
      onTouchStart={handleTouchStart}
      onTouchEnd={handleTouchEnd}
    >
      <div className="relative z-10">
        <p className="text-xs text-fg-dim">Featured</p>
        <h2 className="text-base sm:text-2xl font-semibold text-fg break-words line-clamp-2">
          {entry?.displayName || slot.id}
        </h2>
        <p className="text-sm text-fg-2 max-w-xl mt-1 line-clamp-1 sm:line-clamp-none">{slot.blurb}</p>
        <Button size="lg" onClick={() => onOpen(slot.id)} className="mt-3 self-start">
          View details
        </Button>
      </div>
      {slots.length > 1 && (
        <div className="absolute bottom-3 right-4 flex gap-1.5 z-10">
          {slots.map((_, i) => (
            <button
              key={i}
              type="button"
              aria-label={`Go to slot ${i + 1}`}
              onClick={() => setIndex(i)}
              className={`w-2 h-2 rounded-full transition-opacity ${i === index ? "bg-fg opacity-90" : "bg-fg-dim opacity-40 hover:opacity-70"}`}
            />
          ))}
        </div>
      )}
    </section>
  );
}
