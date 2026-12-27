// Watchers behind docComments:watch/:unwatch, one per file that holds comments, counted per window or phone. The push goes
// to every client unfiltered; this module only decides when to fire.
import type { CommentsWatchTarget } from './doc-comments-store';
import { watchPath, WatchCounts } from '../watch-hub';

let emit: ((sourcePath: string, projectRoot: string | undefined) => void) | null = null;
const watches = new WatchCounts();
const targets = new Map<string, CommentsWatchTarget>();

/** Set once at startup; ipc-handlers owns who hears it. */
export function initDocCommentsWatcher(onChange: (sourcePath: string, projectRoot: string | undefined) => void): void {
  emit = onChange;
}

const announce = (t: CommentsWatchTarget) => emit?.(t.sourcePath, t.projectRoot);

// Far more than a screen shows; a phone may ask for any file it can read. Past it, comments still list and save.
const MAX_PER_SCREEN = 32;

export function watchComments(target: CommentsWatchTarget, subscriberId: number): { ok: boolean } {
  const held = watches.keysOf(subscriberId);
  if (held.length >= MAX_PER_SCREEN && !held.includes(target.file)) return { ok: false };
  watches.add(target.file, subscriberId, () => {
    targets.set(target.file, target);
    const stop = watchPath(target.file, 'file', () => announce(target));
    return () => { targets.delete(target.file); stop(); };
  });
  return { ok: true };
}

/** A comment changed inside an Office editor holding this (real) path: reading views re-read it now
 *  rather than after its autosave. */
export function nudgeDocumentComments(absolutePath: string): void {
  const target = targets.get(absolutePath);
  if (target) announce(target);
}

export const unwatchComments = (target: CommentsWatchTarget, subscriberId: number): void => watches.remove(target.file, subscriberId);
/** A window or socket died without unwatching. */
export const dropDocCommentsSubscriber = (subscriberId: number): void => watches.drop(subscriberId);

/** Test helper: tear everything down between cases. */
export function __resetDocCommentsWatcherForTest(): void {
  watches.clear();
  emit = null;
}
