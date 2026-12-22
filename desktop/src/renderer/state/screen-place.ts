// screen-place.ts — has the person moved on since they clicked Resume?
//
// A reopening chat takes the screen at once, unless the person has since gone to another chat
// or typed in one: then it opens quietly.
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

/** Count typing anywhere (key presses too: a terminal raises no input event). `ignored`: typing
 *  that is part of reopening. */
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

// Chats this window started: going to one is moving on. Two lists, since the announcement may
// come before or after the answer that names the chat.
const starting = new Set<object>();
const started = new Set<string>();
/** Wrap every start the person makes in this window, other than a Resume. */
export function startedHere<T>(start: Promise<T>): Promise<T> {
  const token = {};
  starting.add(token);
  Promise.resolve(start).then((info: any) => {
    const id = info?.id ?? info?.sessionId;
    if (starting.delete(token) && id) started.add(id); // not announced yet
  }, () => { starting.delete(token); });
  return start;
}
/** Is the chat just announced one of those? Each start stands for one announcement. */
export function wasStartedHere(id: string): boolean {
  if (started.delete(id)) return true;
  const [waiting] = starting;
  return waiting !== undefined && starting.delete(waiting);
}

export const placeNow = (current: string | null): ScreenPlace => ({ at: current, typed });

/** `own`: the reopening chat's tabs. `listed`: a chat that closed was left by the app. */
export function movedOn(from: ScreenPlace, current: string | null, own: string[], listed: (id: string) => boolean): boolean {
  if (current !== null && own.includes(current)) return false;
  if (from.at !== current && (from.at === null || listed(from.at))) return true;
  return from.typed !== typed;
}
