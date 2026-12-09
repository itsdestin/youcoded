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

/** The ☰ beside the chat's name on the phone bar (HeaderBar.tsx). Destin, 2026-12-09, after five alignments: "i want
 *  the text to better look like its part of/similar to the 3-line menu, then the dots below. slightly reduce gap
 *  between 3-line and text, then make text and 3-liine look more aligned/balanced". Every look puts the ☰ in the
 *  name's line with the dots below, 7px from the name (was about 11px):
 *  letters  the ☰ as tall as the name's tall letters, in the name's colour and about its stroke;
 *  heavy    the same, with bars as thick as today's;
 *  smalls   the ☰ as tall as the small letters, sitting on the line like one more letter;
 *  today    today's ☰ and colour, only centred on the name and closer. */
export type PhoneBarAlign = 'letters' | 'heavy' | 'smalls' | 'today';
export const PHONE_BAR: PhoneBarAlign = pick('phoneBar', ['letters', 'heavy', 'smalls', 'today'] as const, 'letters');

/** The icon on each chat card that opens Session details. Destin, 2026-12-08, on a worded "Details" button: "this
 *  should be iconography"; 2026-12-09, on tag / ⓘ / sliders: "get more creative with it. tag is the best, i strongly
 *  dislike the i circle. more options". All but sliders build on the tag (phone-session-card.tsx DetailsGlyph):
 *  tag      the Resume card's own "Tags & note" icon;
 *  tagpen   the tag with a small pencil at its corner: "change this chat's details";
 *  tags     two tags, one behind the other: "this chat's labels";
 *  tagnote  the tag over a note page: the two things the popup holds most;
 *  card     a small card with a name line and two detail lines: "this chat's details";
 *  sliders  three slider lines, a settings mark. */
export type PhoneDetailsIcon = 'tag' | 'tagpen' | 'tags' | 'tagnote' | 'card' | 'sliders';
export const PHONE_DETAILS_ICON: PhoneDetailsIcon = pick('phoneDetailsIcon', ['tag', 'tagpen', 'tags', 'tagnote', 'card', 'sliders'] as const, 'tag');
