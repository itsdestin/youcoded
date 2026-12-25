// Shapes for the side-by-side comparison view (registry.tsx authors, CompareView.tsx renders).

import type React from 'react';

/** One candidate design; three per round by convention. */
export interface Candidate {
  /** Recorded in the pick history, so renaming one orphans that round's pick. */
  id: string;
  label: string;
  /** What is actually different about this one. */
  note?: string;
  render: () => React.ReactNode;
}

export interface Round {
  /** 1-based. Must match the array position + 1 — the view trusts the array. */
  n: number;
  /** What this round was generated from, e.g. "R1 · B (card-lift), with a lighter border". Empty on round 1. */
  basis?: string;
  candidates: Candidate[];
}

/** How a candidate is mounted: many elements only look right in context. */
export type CompareFrame =
  /** Bare, on the canvas background. Cards, rows, standalone controls. */
  | 'canvas'
  /** Inside a `.layer-surface` panel at dialog width, for dialog CONTENTS; a real Dialog is fixed-position. */
  | 'panel'
  /** Inside a `bg-inset` card, as a row nested in a panel. */
  | 'inset';

export interface CompareSurface {
  /** Stable id; also the localStorage key for this surface's pick history. */
  id: string;
  label: string;
  /** One line: what question is this comparison answering? */
  question: string;
  frame: CompareFrame;
  /** Pane width in px. A number is fixed (a 448px dialog never stretches). A range is fluid: the review deck
   * gives each pane the widest width its row allows and stacks rather than shrinks; the compare tab shows `min`. */
  paneWidth?: number | { min: number; max: number };
  rounds: Round[];
}
