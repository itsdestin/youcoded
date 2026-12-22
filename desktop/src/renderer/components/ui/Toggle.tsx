import React from 'react';
import { FOCUS_RING } from './Button';
import { Tooltip } from './Tooltip';

/**
 * The one toggle, 36x20. Toggle for settings, Checkbox for consent, chips for filters, Radio
 * for option lists.
 */

export type ToggleTone = 'default' | 'danger';

const TRACK_ON: Record<ToggleTone, string> = {
  default: 'bg-accent',
  // Danger uses the destructive token.
  danger: 'bg-destructive',
};

/**
 * The border is in BOTH states (transparent when on): absolute children sit in the padding box,
 * so a one-state border moves the knob. .coarse-hit gives touch a 44px target.
 */
const TRACK_BASE =
  'relative coarse-hit w-9 h-5 rounded-full border transition-colors shrink-0 ' +
  'disabled:opacity-60 disabled:cursor-not-allowed ' +
  FOCUS_RING;

/** Knob offsets inside the border: a symmetric 2px gap. */
const KNOB_LEFT_OFF = 1;
const KNOB_LEFT_ON = 17;

export type ToggleProps = Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'onChange'> & {
  checked: boolean;
  onChange: (next: boolean) => void;
  tone?: ToggleTone;
};

export const Toggle = React.forwardRef<HTMLButtonElement, ToggleProps>(function Toggle(
  { checked, onChange, tone = 'default', className = '', disabled, title, ...rest },
  ref,
) {
  const track = checked
    ? `${TRACK_ON[tone]} border-transparent`
    : 'bg-inset border-edge-dim';

  // `title` renders as the app's Tooltip.
  const control = (
    <button
      ref={ref}
      type="button"
      role="switch"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={`${TRACK_BASE} ${track} ${className}`.trim()}
      {...rest}
    >
      {/* The knob border keeps it visible on light themes. */}
      <span
        className="absolute top-1/2 -translate-y-1/2 w-4 h-4 rounded-full bg-white border border-edge-dim shadow-sm transition-all"
        style={{ left: checked ? KNOB_LEFT_ON : KNOB_LEFT_OFF }}
      />
    </button>
  );
  // Always wrapped, so a changing title never remounts the switch.
  return <Tooltip text={title ?? ''}>{control}</Tooltip>;
});
