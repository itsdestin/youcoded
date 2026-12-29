// A project copy drawn with the large-file ring (in the project list and on the Projects page).
import { stopAsking, type CopyView } from '../../state/project-copy';
import type { AwayFile } from './project-files';
import { copyWords as CW } from './mesh-words';

/** Until the total is known (waiting its turn, preparing) the ring is empty and no size is written. */
export function awayFile(copy: CopyView): AwayFile {
  return { path: copy.chat, size: copy.bytesTotal, done: copy.bytesDone, state: 'downloading' } as AwayFile;
}

/** The words with the ring when nothing is moving: its turn has not come, or the other device is off. */
export function awayWait(copy: CopyView): string | null {
  if (copy.queued || (copy.phase === 'waiting' && !copy.holderName)) return 'Waiting';
  return copy.phase === 'waiting' ? CW.waiting(copy.holderName!) : null;
}

export function stopAway(copy: CopyView): void {
  if (stopAsking(copy)) return;
  void Promise.resolve(window.claude?.mesh?.cancelFetchProject?.({ job: copy.job })).catch((cause) => console.warn('[away-project] Stop did not reach the computer', cause));
}
