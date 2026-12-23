import React from 'react';
import { fieldClasses, type FieldSize } from './field';

/** Text entry on the FIELD surface, any native type. The chat composer is not this. */

export type TextInputProps = Omit<React.InputHTMLAttributes<HTMLInputElement>, 'size'> & {
  /** sm for inline row actions. */
  size?: FieldSize;
};

export const TextInput = React.forwardRef<HTMLInputElement, TextInputProps>(function TextInput(
  { size = 'md', className = '', type = 'text', ...rest },
  ref,
) {
  return <input ref={ref} type={type} className={fieldClasses(size, className)} {...rest} />;
});
