// screen-place.ts — has the person moved on since they clicked Resume?
//
// WHY (Destin's rule through the coordinator, 2026-12-16): a reopening chat takes the screen as soon as it is announced, so the click never looks
// ignored. But a person who went to another chat, or is typing in one, must not have the screen change under them: then it opens quietly.
export interface ScreenPlace {
  /** The chat on screen at the click; null = none. */
  at: string | null;
  /** How much had been typed by then (countTyping). */
  typed: number;
}

let typed = 0;
const TEXT_INPUTS = new Set(['text', 'search', 'url', 'email', 'tel', 'password', 'number']);
const takesText = (el: EventTarget | null): boolean => el instanceof HTMLTextAreaElement
  || (el instanceof HTMLInputElement && TEXT_INPUTS.has(el.type))
  || (el instanceof HTMLElement && (el.isContentEditable || el.closest('[contenteditable="true"]') !== null));

/** Count typing anywhere in the window. WHY key presses as well as input: a terminal handles its keys itself and raises no input event.
 *  `ignored`: a moment whose typing is part of reopening (the Resume list's own search). */
export function countTyping(ignored: () => boolean): () => void {
  const onType = (e: Event) => {
    if (!takesText(e.target) || ignored()) return;
    if (e instanceof KeyboardEvent && (e.key.length !== 1 || e.ctrlKey || e.metaKey || e.altKey)) return;
    typed += 1;
  };
  window.addEventListener('input', onType, true);
  window.addEventListener('keydown', onType, true);
  return () => { window.removeEventListener('input', onType, true); window.removeEventListener('keydown', onType, true); };
}

export const placeNow = (current: string | null): ScreenPlace => ({ at: current, typed });

/** `own`: the tabs of the chat being reopened; being there, or typing there, is not elsewhere.
 *  `listed`: is that chat still there? One that closed was left by the app, not by the person. */
export function movedOn(from: ScreenPlace, current: string | null, own: string[], listed: (id: string) => boolean): boolean {
  if (current !== null && own.includes(current)) return false;
  if (from.at !== current && (from.at === null || listed(from.at))) return true;
  return from.typed !== typed;
}
