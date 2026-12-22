import React from 'react';
import './Slider.css';

/**
 * The one slider: a round handle at the end of a thick fill. A real invisible
 * <input type="range"> lies over the drawing (thumb sized in Slider.css), so keyboard, screen
 * readers and touch are native. The handle centre runs H/2 to width−H/2.
 */
type SliderProps = {
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (next: number) => void;
  /** Once, on release, so a caller can save then. */
  onCommit?: (value: number) => void;
  disabled?: boolean;
  'aria-label': string;
  'aria-valuetext'?: string;
  className?: string;
};

const H = 20;

export function Slider({ value, min, max, step = 1, onChange, onCommit, disabled = false, className = '', ...aria }: SliderProps) {
  const span = max - min || 1;
  const t = Math.min(1, Math.max(0, (value - min) / span));
  return (
    <div className={`relative flex-1 min-w-16 ${disabled ? 'opacity-50' : ''} ${className}`.trim()} style={{ height: H }}>
      <div className="absolute inset-0 rounded-full bg-inset border border-edge-card" aria-hidden="true" />
      <div className="absolute inset-y-0 left-0 rounded-full bg-accent" aria-hidden="true"
        style={{ width: `calc(${H}px + ${t} * (100% - ${H}px))` }} />
      <input
        type="range" min={min} max={max} step={step} value={value} disabled={disabled}
        aria-label={aria['aria-label']} aria-valuetext={aria['aria-valuetext']}
        onChange={(e) => onChange(parseFloat(e.target.value))}
        // Drag ends on pointer up, keys on key up, touch or tab-away on blur.
        onPointerUp={onCommit ? (e) => onCommit(parseFloat((e.target as HTMLInputElement).value)) : undefined}
        onKeyUp={onCommit ? (e) => { if (e.key.startsWith('Arrow') || e.key === 'Home' || e.key === 'End' || e.key === 'PageUp' || e.key === 'PageDown') onCommit(parseFloat((e.target as HTMLInputElement).value)); } : undefined}
        className="yc-slider-input peer absolute inset-0 w-full h-full m-0 opacity-0 cursor-pointer disabled:cursor-not-allowed"
      />
      <div aria-hidden="true"
        className="pointer-events-none absolute top-0.75 rounded-full bg-white border border-edge-dim shadow-sm peer-focus-visible:ring-2 peer-focus-visible:ring-accent transition-transform peer-active:scale-110"
        style={{ width: H - 6, height: H - 6, left: `calc(3px + ${t} * (100% - ${H}px))` }} />
    </div>
  );
}
