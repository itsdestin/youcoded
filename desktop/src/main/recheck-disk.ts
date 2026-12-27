import { recheckAll } from './watch-hub';
import { getPagesService } from './pages/pages-service';

const AT_MOST_EVERY_MS = 1_000;
let timer: ReturnType<typeof setTimeout> | null = null;

/** Call when files may have changed with no event to say so: an assistant's step ended, the window came back into view, the
 *  computer woke. Screens hear only about what really changed. */
export function recheckDisk(): void {
  if (timer) return;
  timer = setTimeout(() => {
    timer = null;
    recheckAll();
    void getPagesService()?.noticeNewFolders().catch(() => {}); // benign: asked again at the next such moment
  }, AT_MOST_EVERY_MS);
  timer.unref?.();
}
