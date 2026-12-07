/**
 * Design options for the phone menu, drawn for Destin's deck (2026-12-07) — one is kept and this file
 * goes once he picks. The practice app (`shoot`) picks one with a URL switch; the real app has no such
 * switch, so it always gets the default (the recommended one).
 *   ?phoneCards=a|b|c   the chat cards (phone-session-card.tsx)
 *   ?phonePlaces=a|b|c  the places row and how a place opens (phone-screen-menu.tsx)
 */
export type PhoneCardStyle = 'a' | 'b' | 'c';
export type PhonePlacesStyle = 'a' | 'b' | 'c';

function pick<T extends string>(name: string, allowed: readonly T[], fallback: T): T {
  try {
    const v = new URLSearchParams(window.location.search).get(name);
    return v && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
  } catch { return fallback; }
}

export const PHONE_CARDS: PhoneCardStyle = pick('phoneCards', ['a', 'b', 'c'] as const, 'a');
export const PHONE_PLACES: PhonePlacesStyle = pick('phonePlaces', ['a', 'b', 'c'] as const, 'a');
