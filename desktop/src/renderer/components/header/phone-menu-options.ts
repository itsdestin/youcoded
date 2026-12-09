/**
 * Design options for the phone menu, drawn for Destin's deck (2026-12-07) — one is kept and this file
 * goes once he picks. The practice app (`shoot`) picks one with a URL switch; the real app has no such
 * switch, so it always gets the default (the recommended one).
 *   ?phoneDetailsIcon=…   see below
 */
function pick<T extends string>(name: string, allowed: readonly T[], fallback: T): T {
  try {
    const v = new URLSearchParams(window.location.search).get(name);
    return v && (allowed as readonly string[]).includes(v) ? (v as T) : fallback;
  } catch { return fallback; }
}

/** The icon on each chat card that opens Session details. Destin, 2026-12-08, on a worded "Details" button: "this
 *  should be iconography"; 2026-12-09: "tag is the best ... more options", then of six: "more like b" (tag and pencil).
 *  tagpen      a smaller tag, the pencil below and right of it;
 *  pentag      a long pencil with a small tag hung at its top;
 *  tagpenin    the full tag with a pencil drawn inside it;
 *  tagpenover  the tag with the pencil laid over its lower corner;
 *  tag         the plain tag, Resume's own icon for this popup. */
export type PhoneDetailsIcon = 'tagpen' | 'pentag' | 'tagpenin' | 'tagpenover' | 'tag';
export const PHONE_DETAILS_ICON: PhoneDetailsIcon = pick('phoneDetailsIcon', ['tagpen', 'pentag', 'tagpenin', 'tagpenover', 'tag'] as const, 'tagpen');
