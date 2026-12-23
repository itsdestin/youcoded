import React from 'react';
import { FIELD_SURFACE, FIELD_TEXT, FIELD_SIZE, type FieldSize } from './field';
import { mergeClasses } from './Button';

/**
 * A field with its action INSIDE it. Its own primitive because the border moves to a wrapper,
 * which must take `focus-within:border-accent` or there is no focus state. With submit AND
 * Cancel, only submit goes inside. Not for modal footers or the composer.
 */

export type InputGroupProps = {
  /** Drives the bare input's padding. */
  size?: FieldSize;
  /** The wrapper dims, since the border is most of what disabled looks like. */
  disabled?: boolean;
  className?: string;
  children: React.ReactNode;
};

const SizeContext = React.createContext<FieldSize>('md');

function InputGroupRoot({ size = 'md', disabled, className = '', children }: InputGroupProps) {
  return (
    <SizeContext.Provider value={size}>
      <div
        // mergeClasses: competing utilities resolve by CSS order, so a caller's `bg-well` would
        // otherwise work by luck.
        className={mergeClasses(
          [
            FIELD_SURFACE,
            'flex items-center gap-1',
            'pr-1',
            'focus-within:border-accent',
            disabled ? 'opacity-50 cursor-not-allowed' : '',
          ].filter(Boolean).join(' '),
          className,
        ).trim()}
      >
        {children}
      </div>
    </SizeContext.Provider>
  );
}

type InputGroupFieldProps = Omit<
  React.InputHTMLAttributes<HTMLInputElement>,
  'size'
> & {
  /** Overrides the group's size. */
  size?: FieldSize;
  /** For a command or other typed-exactly text. */
  mono?: boolean;
};

/** The bare input: no border, background or outline; the wrapper owns them. */
const InputGroupField = React.forwardRef<HTMLInputElement, InputGroupFieldProps>(
  function InputGroupField({ size, mono, className = '', type = 'text', ...rest }, ref) {
    const inherited = React.useContext(SizeContext);
    return (
      <input
        ref={ref}
        type={type}
        className={[
          'flex-1 min-w-0 bg-transparent border-0 outline-none',
          FIELD_TEXT,
          FIELD_SIZE[size ?? inherited],
          'disabled:cursor-not-allowed',
          mono ? 'font-mono' : '',
          className,
        ]
          .filter(Boolean)
          .join(' ')
          .trim()}
        {...rest}
      />
    );
  },
);

export const InputGroup = Object.assign(InputGroupRoot, { Field: InputGroupField });
