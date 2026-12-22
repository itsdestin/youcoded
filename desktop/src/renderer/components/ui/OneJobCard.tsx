import React from 'react';
import { CARD_LEVEL_1 } from './cardLevels';

/**
 * The body of a one-job popup: one card with words, field, then buttons stacked full width,
 * main one first. Shared so these popups cannot drift.
 */
export function OneJobCard({ children, actions }: { children: React.ReactNode; actions: React.ReactNode }) {
  return (
    <div className={`${CARD_LEVEL_1} p-3 space-y-3`}>
      {children}
      {/* `data-parts-agree`: shoot's parts check (scripts/shoot/parts-agree.mjs) reads it. */}
      <div className="flex flex-col gap-2 [&>*]:w-full" data-parts-agree="one-job buttons">
        {actions}
      </div>
    </div>
  );
}

/** `under`: words under a text box, same grey as OneJobHint. */
export function OneJobText({ children, under = false }: { children: React.ReactNode; under?: boolean }) {
  return <div className={`text-xs ${under ? 'text-fg-muted' : 'text-fg-2'} leading-relaxed space-y-2`}>{children}</div>;
}

/** Always name the box: a placeholder vanishes on typing. */
export function OneJobLabel({ htmlFor, children }: { htmlFor: string; children: React.ReactNode }) {
  return <label htmlFor={htmlFor} className="block text-xs font-medium text-fg mb-1.5">{children}</label>;
}

export function OneJobHint({ children }: { children: React.ReactNode }) {
  return <p className="text-xs text-fg-muted mt-1.5">{children}</p>;
}
