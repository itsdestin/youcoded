import { playSound, type SoundCategory } from './sounds';
import { SOUND_BURST_WINDOW_MS } from '../../shared/sound-burst-window';

export { SOUND_BURST_WINDOW_MS };

const quiet = new Set<SoundCategory>();

/**
 * Play a chime, unless the same chime already played within the burst window. The first one plays at once (no delay);
 * the rest of the burst is dropped. Used on a phone, where a reconnect can report many sessions at the same instant.
 */
export function playSoundOncePerBurst(category: SoundCategory): void {
  if (quiet.has(category)) return;
  quiet.add(category);
  setTimeout(() => quiet.delete(category), SOUND_BURST_WINDOW_MS);
  playSound(category);
}
