import { useCallback, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Button } from './ui';
import { BackIcon, ForwardIcon } from './Icons';
import { announce } from '../utils/announce';
import { notFromRemote } from '../../shared/watch-limits';
import { useIsWatchedChat } from '../state/watch-state';

interface TerminalToolbarProps {
  sessionId: string;
}

// One-shot Ctrl per session: on a phone the message box is the only input in terminal view,
// so a held Ctrl turns the next letter typed there into Ctrl+letter, then switches off.
const ctrlHeld = new Set<string>();
const ctrlListeners = new Set<() => void>();
function setCtrlHeld(sessionId: string, held: boolean) {
  if (held === ctrlHeld.has(sessionId)) return;
  if (held) ctrlHeld.add(sessionId); else ctrlHeld.delete(sessionId);
  for (const l of ctrlListeners) l();
}
function useCtrlHeld(sessionId: string): boolean {
  return useSyncExternalStore(
    (l) => { ctrlListeners.add(l); return () => { ctrlListeners.delete(l); }; },
    () => ctrlHeld.has(sessionId),
  );
}
/** True when the change was one letter typed with Ctrl held: it went to the program, so the
 *  box must keep `prev`. */
export function consumeCtrlLetter(sessionId: string, prev: string, next: string): boolean {
  if (!ctrlHeld.has(sessionId)) return false;
  setCtrlHeld(sessionId, false);
  if (next.length !== prev.length + 1) return false;
  let i = 0;
  while (i < prev.length && prev[i] === next[i]) i++;
  if (next.slice(i + 1) !== prev.slice(i)) return false;
  const ch = next[i].toUpperCase();
  if (!/^[A-Z@[\\\]^_]$/.test(ch)) return false;
  window.claude.session.sendInput(sessionId, String.fromCharCode(ch.charCodeAt(0) & 0x1f));
  return true;
}

/** Over remote access the computer refuses input while the connection is down, so say so. */
function sendKey(sessionId: string, input: string): void {
  if (window.claude.session.canSend?.() === false) { announce('Not connected — that key wasn’t sent.'); return; }
  window.claude.session.sendInput(sessionId, input);
}

/** Touch-only special keys for terminal view, in the quick chips' slot and size; sends escape
 *  sequences to the PTY. Keys share the row width and scroll only if they outgrow it.
 *  Left/Right move through Claude Code's side-by-side menus and typing line. */
export default function TerminalToolbar({ sessionId }: TerminalToolbarProps) {
  const ctrl = useCtrlHeld(sessionId);
  // A chat another device runs has no terminal here: the keys stay visible but are switched off, so none of them types into nothing.
  const watched = useIsWatchedChat(sessionId);
  const send = useCallback((input: string) => {
    setCtrlHeld(sessionId, false);
    sendKey(sessionId, input);
  }, [sessionId]);

  return (
    <>
    {watched && <p className="px-3 pt-1 text-2xs text-fg-dim">{notFromRemote('Sending terminal keys')}</p>}
    <div className="scroll-mask scroll-mask--chips flex px-3 py-1 overflow-x-auto scrollbar-none">
      <div className="flex flex-1 items-center gap-1">
        <Key disabled={watched} label="Ctrl" pressed={ctrl} onClick={() => setCtrlHeld(sessionId, !ctrl)} />
        <Key disabled={watched} label="Esc" onClick={() => send('\x1b')} />
        <Key disabled={watched} label="Tab" onClick={() => send('\t')} />
        {/* Enter confirms startup dialogs the chat cannot show. */}
        <Key disabled={watched} label="Enter" onClick={() => send('\r')} />
        {/* Space ticks boxes in multi-select menus (e.g. the startup server question). */}
        <Key disabled={watched} label="Space" onClick={() => send(' ')} />
        <Key disabled={watched} label="Left" icon={<BackIcon className="w-4 h-4" />} onClick={() => send('\x1b[D')} />
        <Key disabled={watched} label="Right" icon={<ForwardIcon className="w-4 h-4" />} onClick={() => send('\x1b[C')} />
      </div>
    </div>
    </>
  );
}

function Key({ label, icon, pressed, onClick, disabled }: { label: string; icon?: React.ReactNode; pressed?: boolean; onClick: () => void; disabled?: boolean }) {
  return (
    <Button
      variant={pressed ? 'primary' : 'raised'}
      size="sm"
      onClick={onClick}
      disabled={disabled}
      aria-pressed={pressed}
      aria-label={icon ? label : undefined}
      // The quick chip's size and corner; min-w-10 makes the row scroll rather than squeeze.
      className="flex-1 min-w-10 h-8 px-1.5 text-2xs rounded-md select-none"
    >
      {icon ?? label}
    </Button>
  );
}

/** Floating scroll arrows over the terminal. Lined up with the message box's send button,
 *  since each chrome style and theme insets the box differently. */
export function TerminalScrollButtons({ sessionId }: TerminalToolbarProps) {
  const watched = useIsWatchedChat(sessionId);
  const send = useCallback((input: string) => sendKey(sessionId, input), [sessionId]);
  const probe = useRef<HTMLDivElement>(null);
  const right = useMessageBoxRightFor(probe);

  return (
    // The touch input bar floats OVER the terminal, so sit above --terminal-bottom-inset.
    <div
      ref={probe}
      data-term-lift=""
      className="absolute z-10 pointer-events-auto flex flex-col gap-1.5 select-none"
      style={{ right: right ?? 8, bottom: 'calc(var(--terminal-bottom-inset, 0px) + 0.5rem)' }}
    >
      <Button variant="raised" size="icon" disabled={watched} aria-label="Scroll up" onClick={() => send('\x1b[A')} className="w-10 h-10 text-fg-2 rounded-md">
        <ForwardIcon className="w-5 h-5 -rotate-90" />
      </Button>
      <Button variant="raised" size="icon" disabled={watched} aria-label="Scroll down" onClick={() => send('\x1b[B')} className="w-10 h-10 text-fg-2 rounded-md">
        <ForwardIcon className="w-5 h-5 rotate-90" />
      </Button>
    </div>
  );
}

/** Distance from the right that lines up over the send button; re-measured on resize. */
// Remembered across mounts and measured before first paint, or the arrows jitter on every
// switch into terminal view.
let lastRight: number | null = null;
function useMessageBoxRightFor(el: React.RefObject<HTMLDivElement | null>): number | null {
  const [right, setRight] = useState<number | null>(lastRight);
  useLayoutEffect(() => {
    const host = el.current?.offsetParent as HTMLElement | null;
    const form = document.querySelector<HTMLElement>('.input-bar-container form');
    if (!host || !form) return;
    const measure = () => {
      const pad = parseFloat(getComputedStyle(form).paddingRight) || 0;
      const next = Math.max(0, Math.round(host.getBoundingClientRect().right - form.getBoundingClientRect().right + pad));
      lastRight = next;
      setRight((prev) => (prev === next ? prev : next));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(form);
    ro.observe(host);
    return () => ro.disconnect();
  }, [el]);
  return right;
}
