import { createContext, useContext } from 'react';
import { useOnScreen } from '../state/on-screen-context';
import { alignToSharedClock } from '../utils/shared-animation-clock';

/** True where nothing is known to be working (a chat whose device cannot be heard): no spinner is drawn. */
export const StillContext = createContext(false);

interface Props {
  size?: 'xs' | 'sm' | 'base' | 'lg' | '3xl';
  colorCycle?: boolean;
  /** For a colour the theme cycle lacks. A className also turns off the theme colour and fixed width; colorCycle is ignored. */
  className?: string;
}

const sizeClass: Record<string, string> = {
  xs: 'text-xs',
  sm: 'text-sm',
  base: 'text-base',
  lg: 'text-lg',
  '3xl': 'text-3xl',
};

/** The frames, colours and timing are CSS (`.braille-spinner`, globals.css): a moving strip, so a spinner costs no
 *  timer, render or layout while it turns. */
export default function BrailleSpinner({ size = 'sm', colorCycle = true, className }: Props) {
  const onScreen = useOnScreen();
  const still = useContext(StillContext);
  const theme = className ? '' : ` braille-spinner--themed${colorCycle ? ' braille-spinner--cycle' : ''}`;

  if (still) return null;
  return (
    <span
      aria-hidden="true"
      className={`braille-spinner${theme} ${sizeClass[size]} leading-none shrink-0 text-center${className ? ` ${className}` : ''}`}
      // Hidden chats stay mounted; their spinners hold still.
      data-still={onScreen ? undefined : ''}
      onAnimationStart={alignToSharedClock}
    >
      {/* Not a span: callers and tests pick their own words out with span selectors. */}
      <b className="braille-spinner__strip"><i /><i /><i /><i /></b>
    </span>
  );
}
