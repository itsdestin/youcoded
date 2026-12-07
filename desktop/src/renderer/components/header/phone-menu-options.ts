/**
 * Design options for the phone menu, drawn for Destin's deck (2026-12-07) — one is kept and this file
 * goes once he picks. The practice app (`shoot`) picks one with a URL switch; the real app has no such
 * switch, so it always gets the default (the recommended one).
 *   ?phoneCards=a|b|c   the chat cards (phone-session-card.tsx)
 *   ?phoneBar=top|center how the ☰ lines up with the chat's name on the phone bar (HeaderBar.tsx)
 */
export type PhoneCardStyle = 'a' | 'b' | 'c';

function pick<T extends string>(name: string, allowed: readonly T[], fallback: T): T {
  try {
    const v = new URLSearchParams(window.location.search).get(name);
    return v && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
  } catch { return fallback; }
}

export const PHONE_CARDS: PhoneCardStyle = pick('phoneCards', ['a', 'b', 'c'] as const, 'a');

/** Destin on the deck, 2026-12-07 (picture of the past chat's bar: "this doesnt look aligned at alll"). top: the
 *  ☰'s top bar level with the name's letter tops and the files button's top; center: the ☰ centred on the name. */
export type PhoneBarAlign = 'top' | 'center';
export const PHONE_BAR: PhoneBarAlign = pick('phoneBar', ['top', 'center'] as const, 'top');
