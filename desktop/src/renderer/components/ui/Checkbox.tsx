import React from 'react';
import { FOCUS_RING } from './Button';

/** Consent checkbox only (design rule 8). */

export type CheckboxProps = Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'onChange'> & {
  checked: boolean;
  onChange: (next: boolean) => void;
};

const MARK_ON = 'bg-accent border border-accent';
const MARK_OFF = 'bg-inset border border-edge-dim';

function Tick() {
  return (
    <svg
      className="w-full h-full text-on-accent"
      fill="none"
      viewBox="0 0 24 24"
      stroke="currentColor"
      strokeWidth={3}
      aria-hidden="true"
    >
      <path strokeLinecap="round" strokeLinejoin="round" d="m5 13 4 4 10-11" />
    </svg>
  );
}

/**
 * The LOOK without a button, for a row that is itself the button (nested buttons are invalid).
 * Decoration: the row carries role and state.
 */
export function CheckboxMark({ checked, className = '' }: { checked: boolean; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={`inline-flex items-center justify-center w-3.5 h-3.5 shrink-0 transition-colors ${checked ? MARK_ON : MARK_OFF} ${className}`.trim()}
      style={{ borderRadius: 4 }}
    >
      {checked && <Tick />}
    </span>
  );
}

export const Checkbox = React.forwardRef<HTMLButtonElement, CheckboxProps>(function Checkbox(
  { checked, onChange, className = '', disabled, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type="button"
      role="checkbox"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={
        'inline-flex items-center justify-center w-3.5 h-3.5 shrink-0 transition-colors coarse-hit ' +
        'disabled:opacity-50 disabled:cursor-not-allowed ' +
        FOCUS_RING +
        ' ' +
        (checked ? 'bg-accent border border-accent' : 'bg-inset border border-edge-dim') +
        ' ' +
        className
      }
      // Literal 4px: a themed radius would turn it into a circle that reads as a Radio.
      style={{ borderRadius: 4 }}
      {...rest}
    >
      {checked && (
        <svg
          className="w-full h-full text-on-accent"
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth={3}
          aria-hidden="true"
        >
          <path strokeLinecap="round" strokeLinejoin="round" d="m5 13 4 4 10-11" />
        </svg>
      )}
    </button>
  );
});
