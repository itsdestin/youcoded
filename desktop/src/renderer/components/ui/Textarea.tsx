import React from 'react';
import { fieldClasses, type FieldSize } from './field';

/** Multi-line entry on the FIELD surface. The chat composer is deliberately not this. */

export type TextareaProps = React.TextareaHTMLAttributes<HTMLTextAreaElement> & {
  size?: FieldSize;
  /** Off by default: drag-resize fights popup layout. */
  resizable?: boolean;
};

export const Textarea = React.forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea(
  { size = 'md', className = '', resizable = false, ...rest },
  ref,
) {
  return (
    <textarea
      ref={ref}
      className={fieldClasses(size, `${resizable ? '' : 'resize-none'} ${className}`.trim())}
      {...rest}
    />
  );
});
