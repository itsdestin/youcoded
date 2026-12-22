// What moves while the Android keyboard glides, and the hand-over (see state/keyboard-glide.ts).

/** Fired on window when the chat's keyboard offset changes. */
export const KEYBOARD_OFFSET_EVENT = 'youcoded:keyboard-offset';

// The glide does not write the root variable each step (restyling the whole page costs most of
// a frame): only what visibly moves is transformed. At the end --vvp-offset takes the value
// once and the direct changes are removed in the same frame. One unit: show, clear and settle
// share state and the hand-over must be one frame.
export function createKeyboardLiveLift() {
  let settled = 0;                // what --vvp-offset on <html> says
  // Measured once per glide, or the lift piles up.
  let edgeBase: Map<HTMLElement, string> | null = null;
  // Looked up each frame: a screen may be rebuilt mid-glide.
  const liveEls = () => ({
    bar: document.querySelector<HTMLElement>('.bottom-float:not(.buddy-chat-bottom)'),
    hint: document.querySelector<HTMLElement>('.empty-chat-hint'),
    // A touch terminal rides up with the bar (globals.css [data-term-lift]).
    lifts: document.querySelectorAll<HTMLElement>('[data-term-lift]'),
    edges: [...document.querySelectorAll<HTMLElement>('.chrome-glass, .chrome-outline')],
  });
  const clear = () => {
    const { bar, hint, lifts } = liveEls();
    if (bar) bar.style.transform = '';
    for (const el of lifts) el.style.transform = '';
    if (hint) hint.style.transform = '';
    if (edgeBase) for (const el of edgeBase.keys()) el.style.removeProperty('--bottom-chrome-total');
    edgeBase = null;
  };
  return {
    /** First glide step until hand-over. */
    gliding: () => edgeBase !== null,
    show(c: number) {
      const lift = c - settled;
      const { bar, hint, lifts, edges } = liveEls();
      if (bar) bar.style.transform = `translateY(${-c}px)`;
      // Keep --term-grid-lift (keyboard.css) or the grid jumps down and back.
      for (const el of lifts) el.style.transform = `translateY(calc(${-c}px - var(--term-grid-lift, 0px)))`;
      if (hint) hint.style.transform = `translateY(${-c / 2}px)`;
      if (!edgeBase) edgeBase = new Map(edges.map((el) => [el, getComputedStyle(el).getPropertyValue('--bottom-chrome-total').trim()]));
      for (const [el, base] of edgeBase) if (base) el.style.setProperty('--bottom-chrome-total', `calc(${base} + ${lift}px)`);
      window.dispatchEvent(new CustomEvent(KEYBOARD_OFFSET_EVENT, { detail: { lift } }));
    },
    /** Hand-over in one call. */
    settle(c: number) {
      settled = c;
      document.documentElement.style.setProperty('--vvp-offset', `${c}px`);
      clear();
      // ChatView keeps the newest message above the keyboard.
      window.dispatchEvent(new CustomEvent(KEYBOARD_OFFSET_EVENT, { detail: { lift: 0 } }));
    },
  };
}
