// Notices that an open file may have changed on disk; the caller decides whether it was someone else (design §4a).
import { watch } from 'node:fs';
import path from 'node:path';

/** A program writing in place sends many events; wait for it to stop before looking. */
const QUIET_MS = 700;

export function watchOfficeFile(file: string, onTouched: () => void): () => void {
  const name = path.basename(file);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    // The folder, not the file: a save that renames a new file over the old one is lost by a file watch.
    const watcher = watch(path.dirname(file), (_event, changed) => {
      if (changed !== null && changed !== name) return;
      clearTimeout(timer);
      timer = setTimeout(onTouched, QUIET_MS);
    });
    const stop = () => { clearTimeout(timer); watcher.close(); };
    watcher.on('error', stop); // the folder went away
    watcher.unref?.();
    return stop;
  } catch {
    // benign: no live reload here; saving still keeps the other version before writing over it.
    return () => {};
  }
}
