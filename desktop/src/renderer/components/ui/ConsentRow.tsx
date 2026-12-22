import React from 'react';
import { CheckboxMark } from './Checkbox';
import { FOCUS_RING } from './Button';

/**
 * The "I understand" line: the whole row is the checkbox (role="checkbox"), with CheckboxMark
 * so there is one focus stop. The caller disables its button until ticked.
 */
export type ConsentRowProps = {
  checked: boolean;
  onChange: (next: boolean) => void;
  children: React.ReactNode;
  disabled?: boolean;
  className?: string;
};

export function ConsentRow({ checked, onChange, children, disabled, className = '' }: ConsentRowProps) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={[
        'w-full flex items-start gap-2.5 rounded-lg border px-3 py-2.5 text-left text-xs text-fg transition-colors',
        'disabled:opacity-50 disabled:cursor-not-allowed',
        FOCUS_RING,
        // `surface-1` only when unticked, or the surface-level rule paints over the accent tint.
        checked ? 'border-accent bg-accent/15' : 'surface-1 border-edge-card bg-inset/50 hover:bg-inset',
        className,
      ].filter(Boolean).join(' ')}
    >
      <CheckboxMark checked={checked} className="mt-px" />
      <span className="min-w-0 flex-1 leading-relaxed">{children}</span>
    </button>
  );
}
