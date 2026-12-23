import React, { useLayoutEffect, useState } from 'react';

// Overlay primitives over .layer-scrim / .layer-surface (globals.css). Layers: L1 drawer,
// L2 popup, L3 destructive confirmation, L4 system (toasts).

export type OverlayLayer = 1 | 2 | 3 | 4;

const SCRIM_Z: Record<OverlayLayer, number> = { 1: 40, 2: 60, 3: 70, 4: 100 };

// The only place layer numbers are decided (design rule 11): import, never hand-write z-[61].
export const CONTENT_Z: Record<OverlayLayer, number> = { 1: 50, 2: 61, 3: 71, 4: 100 };

// For a popover spawned from a host in the z-9000 band, or it lands behind its own host.
export const POPOVER_Z = 9001;

// Hints sit above everything, including the 9000 band; safe because hover hints are
// pointer-events-none.
export const TOOLTIP_Z = 10000;

// A popup over a popup: each scrim takes a depth and lifts itself (and the Dialog its panel)
// by 2 per depth, so it blurs the one beneath. Capped so it never reaches the next layer.
const MAX_STACK_DEPTH = 4;
const openDepths = new Set<number>();

/** Depth among the open scrims (0 = nothing under it). */
export function useOverlayDepth(active: boolean): number {
  const [depth, setDepth] = useState(0);
  // Layout effect, so there is no flash before the lift.
  useLayoutEffect(() => {
    if (!active) return;
    let d = 0;
    for (const used of openDepths) d = Math.max(d, used + 1);
    d = Math.min(d, MAX_STACK_DEPTH);
    openDepths.add(d);
    setDepth(d);
    return () => { openDepths.delete(d); };
  }, [active]);
  return depth;
}

export const stackLift = (depth: number) => depth * 2;

type ScrimProps = {
  layer: OverlayLayer;
  /** Blur even over a solid theme. */
  blurBackground?: boolean;
  /** The depth a caller already took (Dialog); else the scrim takes its own. */
  depth?: number;
  onClick?: (e: React.MouseEvent) => void;
  className?: string;
  style?: React.CSSProperties;
  children?: React.ReactNode;
};

export function Scrim({ layer, depth, blurBackground, onClick, className = '', style, children }: ScrimProps) {
  // So a Dialog opened over it counts it.
  const own = useOverlayDepth(depth === undefined);
  const d = depth ?? own;
  return (
    <div
      className={`layer-scrim ${className}`.trim()}
      data-layer={layer}
      data-blur-background={blurBackground || undefined}
      style={{ zIndex: SCRIM_Z[layer] + stackLift(d), ...style }}
      onClick={onClick}
    >
      {children}
    </div>
  );
}

type OverlayPanelProps = {
  layer: OverlayLayer;
  destructive?: boolean;
  className?: string;
  style?: React.CSSProperties;
  onClick?: (e: React.MouseEvent) => void;
  /** A scrolling AnchorTip bubble needs this. */
  onMouseDown?: (e: React.MouseEvent) => void;
  onPointerEnter?: (e: React.PointerEvent) => void;
  onPointerLeave?: (e: React.PointerEvent) => void;
  children?: React.ReactNode;
  role?: string;
  /** Tooltip's bubble is the `aria-describedby` target. */
  id?: string;
  tabIndex?: number;
  'aria-modal'?: boolean;
  'aria-labelledby'?: string;
  'aria-label'?: string;
  /** Declared so tests/aria-props.test.ts allows it. */
  'aria-live'?: 'off' | 'polite' | 'assertive';
};

// Single element on purpose: an inner blur child painted above non-positioned children and
// made every panel look blank. Blur under a centring transform is solved per component.
export const OverlayPanel = React.forwardRef<HTMLDivElement, OverlayPanelProps>(
  ({ layer, destructive, className = '', style, children, ...rest }, ref) => (
    <div
      ref={ref}
      className={`layer-surface ${className}`.trim()}
      data-layer={layer}
      data-destructive={destructive ? '' : undefined}
      style={{ zIndex: CONTENT_Z[layer], ...style }}
      {...rest}
    >
      {children}
    </div>
  ),
);
OverlayPanel.displayName = 'OverlayPanel';
