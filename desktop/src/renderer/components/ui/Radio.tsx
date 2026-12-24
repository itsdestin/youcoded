import React from 'react';
import { FOCUS_RING } from './Button';

/** Option lists. Use RadioGroup: one tab stop with arrow-key navigation. */

export type RadioProps = Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'onChange'> & {
  checked: boolean;
  onChange: () => void;
};

export const Radio = React.forwardRef<HTMLButtonElement, RadioProps>(function Radio(
  { checked, onChange, className = '', disabled, ...rest },
  ref,
) {
  return (
    <button
      ref={ref}
      type="button"
      role="radio"
      aria-checked={checked}
      disabled={disabled}
      onClick={onChange}
      className={
        'inline-flex items-center justify-center w-3.5 h-3.5 shrink-0 rounded-full transition-colors coarse-hit ' +
        'disabled:opacity-50 disabled:cursor-not-allowed ' +
        FOCUS_RING +
        ' ' +
        (checked ? 'bg-inset border border-accent' : 'bg-inset border border-edge-dim') +
        ' ' +
        className
      }
      {...rest}
    >
      {checked && <span className="w-1.5 h-1.5 rounded-full bg-accent" aria-hidden="true" />}
    </button>
  );
});

export type RadioGroupProps = {
  /** Visual order; arrows walk it. */
  options: readonly string[];
  value: string;
  onChange: (next: string) => void;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  className?: string;
  children: React.ReactNode;
};

/** Roving tabindex; arrows move and wrap. */
export function RadioGroup({
  options,
  value,
  onChange,
  className = '',
  children,
  ...aria
}: RadioGroupProps) {
  const onKeyDown = (e: React.KeyboardEvent) => {
    // Do not steal arrows from an input inside an option's body.
    const tag = (e.target as HTMLElement)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target as HTMLElement)?.isContentEditable) return;
    const delta = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1
      : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1
      : 0;
    if (delta === 0) return;
    e.preventDefault();
    const i = options.indexOf(value);
    if (i === -1) return;
    const next = (i + delta + options.length) % options.length;
    onChange(options[next]);
    (e.currentTarget as HTMLElement).querySelectorAll<HTMLElement>('[role="radio"]')[next]?.focus();
  };

  return (
    <div role="radiogroup" className={className} onKeyDown={onKeyDown} {...aria}>
      {children}
    </div>
  );
}
