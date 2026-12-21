/**
 * How long after a chime the same chime stays quiet.
 *
 * WHY 1.5 s: a phone reconnecting hears about every waiting conversation in one push, and a few more can follow from the
 * slower status feed within a second or so — all of that is ONE "come look" moment and must sound once. It is also about as
 * long as a chime itself lasts, so a second one inside it would only overlap the first. It is short enough that two asks
 * that really are separate (seconds apart) each still get their own sound.
 * WHY in shared/ (card #232): the computer now decides the "response ready" chime for every screen, with the same window.
 */
export const SOUND_BURST_WINDOW_MS = 1500;
