// Phone tabs: one navigator for the bar drawn by five screens, whose open state lives in three places. App
// registers the one function that closes the others and opens the chosen one in the same render, so the chat
// never shows through. A tab swaps in place: `data-phone-tab` turns the slides off for that moment
// (globals.css); ☰ from the chat and ✕ back to it still slide.

/** 'chat': close every screen and show the chat (the swipe that leaves a screen, phone-place-nav usePhonePlaceSwipe). */
export type PhoneDest = 'chat' | 'sessions' | 'projects' | 'pages' | 'marketplace' | 'settings' | 'games' | { page: string };

let go: ((d: PhoneDest) => void) | null = null;
/** App registers the navigator while mounted; returns the cleanup. */
export function registerPhoneNav(fn: (d: PhoneDest) => void): () => void {
  go = fn;
  return () => { if (go === fn) go = null; };
}

let switching = false;
let timer: number | undefined;
/** True for the moment of a tab switch: the menu then leaves at once instead of sliding (usePhoneMenuLeaving). */
export function isPhoneTabSwitch(): boolean { return switching; }

/** Go to a tab, Games or a pinned page, from the bar. */
export function goPhone(d: PhoneDest): void {
  const root = document.documentElement;
  switching = true;
  root.setAttribute('data-phone-tab', '');
  window.clearTimeout(timer);
  // Long enough for the new screen's first frame; short enough that ✕ right after still slides.
  timer = window.setTimeout(() => { switching = false; root.removeAttribute('data-phone-tab'); }, 350);
  go?.(d);
}
