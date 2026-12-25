// A project copy drawn with the large-file ring (in the project list and on the Projects page).
import type { CopyView } from '../../state/project-copy';
import type { AwayFile } from './project-files';

/** Until the total is known (waiting its turn, preparing) the ring is empty and no size is written. */
export function awayFile(copy: CopyView): AwayFile {
  return { path: copy.chat, size: copy.bytesTotal, done: copy.bytesDone, state: 'downloading' } as AwayFile;
}

export function stopAway(copy: CopyView): void {
  void Promise.resolve(window.claude?.mesh?.cancelFetchProject?.({ job: copy.job })).catch((cause) => console.warn('[away-project] Stop did not reach the computer', cause));
}
