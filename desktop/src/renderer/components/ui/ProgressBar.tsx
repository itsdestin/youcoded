
/** Determinate progress. The track is always bg-inset. */

export type ProgressBarProps = {
  /** Clamped. */
  percent: number;
  color?: string;
  showLabel?: boolean;
  'aria-label'?: string;
  className?: string;
};

export function ProgressBar({
  percent,
  color,
  showLabel = false,
  className = '',
  'aria-label': ariaLabel,
}: ProgressBarProps) {
  const pct = Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : 0));

  return (
    <div className={`flex items-center gap-2 ${className}`.trim()}>
      <div
        className="flex-1 h-1.5 rounded-full bg-inset overflow-hidden"
        role="progressbar"
        aria-valuenow={Math.round(pct)}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-label={ariaLabel}
      >
        <div
          // Width only: transitioning `all` smears status-hue changes.
          className={`h-full rounded-full transition-[width] duration-300 ease-out ${color ? '' : 'bg-accent'}`}
          style={{ width: `${pct}%`, backgroundColor: color }}
        />
      </div>
      {showLabel && (
        <span className="text-xs text-fg-muted tabular-nums shrink-0">{Math.round(pct)}%</span>
      )}
    </div>
  );
}
