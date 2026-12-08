/**
 * Design options for the phone menu, drawn for Destin's deck (2026-12-07) — one is kept and this file
 * goes once he picks. The practice app (`shoot`) picks one with a URL switch; the real app has no such
 * switch, so it always gets the default (the recommended one).
 *   ?phoneBar=…, ?phoneDots=…, ?phoneDetailsIcon=…   see each below
 */
function pick<T extends string>(name: string, allowed: readonly T[], fallback: T): T {
  try {
    const v = new URLSearchParams(window.location.search).get(name);
    return v && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
  } catch { return fallback; }
}

/** How the ☰ lines up with the chat's name on the phone bar (HeaderBar.tsx). Destin, 2026-12-08, after two
 *  options: "neither. ... give me a better range of alignement options".
 *  top      the ☰'s top bar level with the tops of the name's letters (and the files button's top);
 *  name     the ☰ centred on the name's line alone;
 *  block    the ☰ centred on the name and the dots together;
 *  dots     the ☰'s bottom bar level with the dots;
 *  buttons  the ☰ centred on the files and terminal buttons at the right, name and dots centred on it too. */
export type PhoneBarAlign = 'top' | 'name' | 'block' | 'dots' | 'buttons';
export const PHONE_BAR: PhoneBarAlign = pick('phoneBar', ['top', 'name', 'block', 'dots', 'buttons'] as const, 'top');

/** The space between the name's letters and the status dots. Destin, 2026-12-08: the first spacing "mess[ed] up
 *  the dot spacing" (too far), the second was "too close to the text now". Three steps in between. */
export type PhoneDotsGap = 'tight' | 'mid' | 'loose';
export const PHONE_DOTS: PhoneDotsGap = pick('phoneDots', ['tight', 'mid', 'loose'] as const, 'mid');

/** The icon on each chat card that opens Session details. Destin, 2026-12-08, on a worded "Details" button: "this
 *  should be iconography". tag: the Resume card's own "Tags & note" icon; info: the ⓘ; sliders: a settings mark. */
export type PhoneDetailsIcon = 'tag' | 'info' | 'sliders';
export const PHONE_DETAILS_ICON: PhoneDetailsIcon = pick('phoneDetailsIcon', ['tag', 'info', 'sliders'] as const, 'tag');
