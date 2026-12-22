import React from 'react';
import { Button, type ButtonVariant } from './Button';

/** The one popup ✕. */

export type CloseButtonProps = Omit<
  React.ButtonHTMLAttributes<HTMLButtonElement>,
  'children' | 'aria-label'
> & {
  label?: string;
  /** 'icon-sm' on a chip-height bar. */
  size?: 'icon' | 'icon-sm';
  /** For an accent fill; a className would not override ghost's hover. */
  variant?: ButtonVariant;
};

export const CloseButton = React.forwardRef<HTMLButtonElement, CloseButtonProps>(
  function CloseButton({ label, variant = 'ghost', size = 'icon', ...rest }, ref) {
    return (
      <Button ref={ref} size={size} variant={variant} aria-label={label ?? 'Close'} {...rest}>
        <svg
          className={size === 'icon-sm' ? 'w-3 h-3' : 'w-4 h-4'}
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth={2}
          aria-hidden="true"
        >
          <path strokeLinecap="round" strokeLinejoin="round" d="M6 18L18 6M6 6l12 12" />
        </svg>
      </Button>
    );
  },
);
