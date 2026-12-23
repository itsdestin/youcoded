import { useCallback, useEffect, useRef } from 'react';
import { lastInputWasPointer } from '../utils/input-modality';
import { takeDroppedFocus } from '../components/ui/use-dialog-focus';

/**
* After a pointer switch in chat view, the message box takes focus. The strip marks which switches count
* (`markPointerSwitch`: not keyboard, not automatic). Known edge: the Shift-hold switcher waits for the box to blur.
* InputBar.focusAfterSwitch decides whether focus may move.
*/
const INTENT_MS = 1500;
let markedAt = -Infinity;
export function markPointerSwitch(): void { markedAt = Date.now(); }

/** A start can take this long before its message box is usable. */
const START_MS = 60_000;
let keyed: { from: string | null; at: number } | null = null;
/** A chat is being started or closed from the keyboard: the message box takes focus once the chat this leads to
 *  is on screen and usable. `from` is the chat on screen now, or null when a chat behind it is closing.
 *  Call the returned function if this leaves the window on the same chat, or a later switch would take focus. */
export function markKeyboardStartOrClose(from: string | null): () => void {
  const mark = lastInputWasPointer() ? null : { from, at: Date.now() };
  keyed = mark;
  return () => { if (keyed === mark) keyed = null; };
}

export function useFocusComposerAfterSwitch(
  sessionId: string | null,
  viewMode: 'chat' | 'terminal',
  focusComposer: () => void,
  usable = true,
  chats = 0,
): (id: string) => void {
  const pending = useRef<string | null>(null);
  const noteUserSwitch = useCallback((id: string) => {
    if (Date.now() - markedAt > INTENT_MS) return;
    markedAt = -Infinity;  // single use
    pending.current = id;
  }, []);
  const focusRef = useRef(focusComposer);
  focusRef.current = focusComposer;
  useEffect(() => {
    if (pending.current !== sessionId) return;
    pending.current = null;
    if (viewMode !== 'chat') return;  // terminal view focuses itself
    // The pill takes focus as the press finishes, after this commit.
    const raf = requestAnimationFrame(() => focusRef.current());
    return () => cancelAnimationFrame(raf);
  }, [sessionId, viewMode]);
  useEffect(() => {
    // The only chat was closed: there is no message box, so the empty screen takes the keyboard.
    if (keyed?.from && !sessionId && chats === 0) {
      keyed = null;
      requestAnimationFrame(() => takeDroppedFocus(document.querySelector<HTMLElement>('[data-empty-screen]')));
      return;
    }
    if (!keyed || !sessionId || sessionId === keyed.from || !usable) return;
    const late = Date.now() - keyed.at > START_MS;
    keyed = null;
    if (late || viewMode !== 'chat') return;
    // After a closing popup has handed focus back; no cleanup, so a later change cannot take it back.
    requestAnimationFrame(() => focusRef.current());
  }, [sessionId, viewMode, usable, chats]);
  return noteUserSwitch;
}

/** May the message box take focus from what has it now? Nothing, or the chat pill just clicked: yes. `asked`
 *  (a button opened this chat) also takes it from a button, never from a field or a page: a chat can take
 *  seconds to start, and by then the person may be typing elsewhere. */
export function mayTakeFocus(active: Element | null, asked = false): boolean {
  if (!active || active === document.body || active.closest('[data-session-strip]')) return true;
  return asked && !active.matches('input, textarea, select, iframe, [contenteditable]:not([contenteditable="false"])');
}
