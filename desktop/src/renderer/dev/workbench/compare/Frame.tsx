// Mounts a candidate in the context its real counterpart has. Shared by CompareView and the live review
// route so a candidate looks the same in both.
import React from 'react';
import type { CompareFrame } from './types';

/** Default pane width. Must match PANE_WIDTH in the workspace's scripts/ui-review/deck/live.py. */
export const PANE_WIDTH = 360;

/** A number is `{ min: n, max: n }`. */
export function paneWidthRange(w: number | { min: number; max: number } | undefined): { min: number; max: number } {
  if (w === undefined) return { min: PANE_WIDTH, max: PANE_WIDTH };
  if (typeof w === 'number') return { min: w, max: w };
  return { min: Math.min(w.min, w.max), max: Math.max(w.min, w.max) };
}

export function Frame({ frame, width, children }: {
  frame: CompareFrame; width?: number; children: React.ReactNode;
}) {
  const style = width ? { width } : undefined;
  if (frame === 'panel') {
    // `.layer-surface` is what a Dialog gets. The real Dialog is fixed-position and would stack all three.
    return <div className="layer-surface overflow-hidden" style={style}>{children}</div>;
  }
  if (frame === 'inset') {
    return <div className="rounded-lg border border-edge-dim bg-inset overflow-hidden" style={style}>{children}</div>;
  }
  return <div style={style}>{children}</div>;
}
