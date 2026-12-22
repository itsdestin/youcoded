import React from 'react';

/**
 * React.memo for an always-mounted surface: while closed (before and after the update) all
 * prop changes are ignored, so shell re-renders do not rebuild it. Plain memo never bails
 * out here (fresh inline callbacks). Safe because any `open` flip renders with current props.
 * Pinned by tests/busy-app-render-budget.test.tsx.
 */
export function memoWhileClosed<P extends { open: boolean }>(Component: React.ComponentType<P>): React.MemoExoticComponent<React.ComponentType<P>> {
  return React.memo(Component, (prev, next) => {
    if (!prev.open && !next.open) return true;
    const a = prev as Record<string, unknown>;
    const b = next as Record<string, unknown>;
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    return keys.every((k) => Object.is(a[k], b[k]));
  });
}
