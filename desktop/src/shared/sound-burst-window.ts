/**
 * How long after a chime the same chime stays quiet. A reconnecting phone hears every waiting conversation at once,
 * with a few more from the slower status feed: one "come look" moment. About one chime long, so two separate asks
 * still each sound. Shared: main decides the "response ready" chime with the same window.
 */
export const SOUND_BURST_WINDOW_MS = 1500;
