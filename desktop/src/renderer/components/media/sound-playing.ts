// The one made sound (or recording) that is playing in this window, so starting another, or the microphone, can stop it.
export const soundPlaying: { current: { stop: () => void } | null } = { current: null };
