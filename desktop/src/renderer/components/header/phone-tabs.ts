// Phone tabs (2026-12-10). Destin: "add a "sessions" tab at the bottom, so the main 4 options would be sessions projects
// pages settings, then make the whole thing a drawer of sorts that i can swipe upwards to access games and my pinned
// pages"; "clicking any of the bottom buttons ... seems to make the whole screen like flicker/reset breifly before the
// new page slides in".
//
// WHY one navigator: the bar is drawn by five screens (the ☰ menu, Projects, Pages, Settings, Games), but which screens
// are open lives in three places (App's settingsOpen, the artifact store, the game store). App registers the one
// function that closes every other screen and opens the chosen one, in the same render, so there is never a frame with
// no screen (the chat showing through was the flicker).
//
// WHY no slide between tabs: a tab bar swaps in place, the way phone apps' tab bars do. A tab switch marks the page for
// one moment (`data-phone-tab`), and globals.css turns off the menu's, the screens' and Settings' slides while it is set.
// The slides stay for what is not a tab switch: ☰ from the chat, and ✕ back to it.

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
