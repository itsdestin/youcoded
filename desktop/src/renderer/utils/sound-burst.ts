import { playSound, type SoundCategory } from './sounds';
import { SOUND_BURST_WINDOW_MS } from '../../shared/sound-burst-window';

export { SOUND_BURST_WINDOW_MS };

const quiet = new Set<SoundCategory>();

/** Play a chime unless it just played (a phone reconnect can report many sessions at once). */
export function playSoundOncePerBurst(category: SoundCategory): void {
  if (quiet.has(category)) return;
  quiet.add(category);
  setTimeout(() => quiet.delete(category), SOUND_BURST_WINDOW_MS);
  playSound(category);
}
