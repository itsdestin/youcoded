import { createContext, useContext, useSyncExternalStore } from 'react';
import { useOnScreen } from '../state/on-screen-context';

const FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

// One palette descriptor, so the cycle cannot address a missing colour. The signal stops at fg-muted.
const THEME_COLORS = [
  ['--fg-dim', '#B0B0B0'], ['--fg-2', '#D0D0D0'],
  ['--accent', '#85C1E9'], ['--fg-muted', '#A8D8A8'],
] as const;

function getThemeColors(): string[] {
  const style = getComputedStyle(document.documentElement);
  return THEME_COLORS.map(([name, fallback]) => style.getPropertyValue(name).trim() || fallback);
}

// ONE timer for all on-screen spinners: a 40ms interval, not rAF, which wakes at the display's refresh rate.
let frameIndex = 0;
let colorIndex = 0;
let version = 0;
let lastFrameTick = 0;
let lastColorTick = 0;
let timerId: ReturnType<typeof setInterval> | null = null;
const listeners = new Set<() => void>();

function tick() {
  const now = performance.now();
  let changed = false;
  if (now - lastFrameTick >= 80) {
    frameIndex = (frameIndex + 1) % FRAMES.length;
    lastFrameTick = now;
    changed = true;
  }
  if (now - lastColorTick >= 600) {
    colorIndex = (colorIndex + 1) % THEME_COLORS.length;
    lastColorTick = now;
    changed = true;
  }
  if (changed) {
    version++;
    listeners.forEach((cb) => cb());
  }
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb);
  if (timerId === null) {
    const now = performance.now();
    lastFrameTick = now;
    lastColorTick = now;
    timerId = setInterval(tick, 40);
  }
  return () => {
    listeners.delete(cb);
    if (listeners.size === 0 && timerId !== null) {
      clearInterval(timerId);
      timerId = null;
    }
  };
}

const getVersion = () => version;
const subscribeIdle = () => () => {};
const getIdleVersion = () => 0;

/** True where nothing is known to be working (a chat whose device cannot be heard): no spinner is drawn. */
export const StillContext = createContext(false);

interface Props {
  size?: 'xs' | 'sm' | 'base' | 'lg' | '3xl';
  colorCycle?: boolean;
  /** For a colour the theme cycle lacks. A className also turns off the inline colour and fixed width; colorCycle is ignored. */
  className?: string;
}

const sizeClass: Record<string, string> = {
  xs: 'text-xs',
  sm: 'text-sm',
  base: 'text-base',
  lg: 'text-lg',
  '3xl': 'text-3xl',
};

export default function BrailleSpinner({ size = 'sm', colorCycle = true, className }: Props) {
  const onScreen = useOnScreen();
  const still = useContext(StillContext);
  // Hidden chats stay mounted but must not subscribe to the clock.
  useSyncExternalStore(onScreen ? subscribe : subscribeIdle, onScreen ? getVersion : getIdleVersion);

  if (still) return null;
  return (
    <span
      className={`${sizeClass[size]} leading-none shrink-0 inline-block text-center${className ? ` ${className}` : ''}`}
      // Fixed 1em width: braille glyphs vary and would reflow.
      style={className ? undefined : {
        color: colorCycle ? getThemeColors()[colorIndex] : getThemeColors()[0],
        width: '1em',
      }}
    >
      {FRAMES[frameIndex]}
    </span>
  );
}
