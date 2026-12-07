
/**
 * Determinate progress (change 46, §1.8).
 *
 * Unifies three near-misses: ModelLoadingBar (bg-well track), FirstRunView
 * (already matched), and LocalModelsSection (unrounded fill). Track is always
 * bg-inset — never bg-well.
 */

export type ProgressBarProps = {
  /** 0-100. Clamped, so callers can pass raw ratios without guarding. */
  percent: number;
  /** Status hue for the fill (UsageCard's thresholds). Omit for bg-accent. */
  color?: string;
  /** Right-aligned percent readout. */
  showLabel?: boolean;
  /** A thin outline round the empty part, so "how far to complete" can be read where the track's own fill matches its surface (a card's panel in a dark theme). Opt-in: every other bar is unchanged. */
  outlined?: boolean;
  'aria-label'?: string;
  className?: string;
};

export function ProgressBar({
  percent,
  color,
  showLabel = false,
  outlined = false,
  className = '',
  'aria-label': ariaLabel,
}: ProgressBarProps) {
  const pct = Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : 0));

  return (
    <div className={`flex items-center gap-2 ${className}`.trim()}>
      <div
        // WHY the outline is opt-in (Mesh Resume list, owner deck chats-3 D-1: "i hate that there is no obvious 100% bar ... it's loading against a bar background with no indication of where complete is"): only the download line asks for it; the other bars keep their look.
        className={`flex-1 ${outlined ? 'h-2 border border-edge' : 'h-1.5'} rounded-full bg-inset overflow-hidden`}
        role="progressbar"
        aria-valuenow={Math.round(pct)}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={ariaLabel}
      >
        <div
          // transition only width — animating a generic `all` here also animates
          // background-color, which makes UsageCard's status-hue changes smear.
          className={`h-full rounded-full transition-[width] duration-300 ease-out ${color ? '' : 'bg-accent'}`}
          style={{ width: `${pct}%`, backgroundColor: color }}
        />
      </div>
      {showLabel && (
        // tabular-nums so the readout doesn't jitter horizontally as digits change
        <span className="text-xs text-fg-muted tabular-nums shrink-0">{Math.round(pct)}%</span>
      )}
    </div>
  );
}
