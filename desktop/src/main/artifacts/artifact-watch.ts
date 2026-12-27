// Live refresh for the file or folder a screen is showing. A screen names it as it does when reading it, and is told
// about nothing else. The caller has already checked that this screen may read it.
import { watchPath, WatchCounts } from '../watch-hub';

export type WatchedThing = { projectRoot: string } & ({ artifactId: string } | { relDir: string });
/** by:'external' because the disk cannot say who wrote. The names are the ones the screen asked with. */
export type DiskChange = WatchedThing & { kind: 'edit' | 'remove' | 'list'; by: 'external' };

// Enough for every pane a phone can show at once, with room to switch.
const PHONE_LIMITS = { file: 8, folder: 4 };

let emit: ((change: DiskChange, screens: number[]) => void) | null = null;
const watches = new WatchCounts();

export function initArtifactWatch(onChange: (change: DiskChange, screens: number[]) => void): void {
  emit = onChange;
}

const kindOf = (thing: WatchedThing) => ('artifactId' in thing ? 'file' : 'folder');
const keyOf = (thing: WatchedThing) => `${kindOf(thing)}\0${thing.projectRoot}\0${'artifactId' in thing ? thing.artifactId : thing.relDir}`;

/** True when a phone already watches as many as it may, and this is not one of them. */
export function phoneWatchesTooMany(thing: WatchedThing, screen: number): boolean {
  const kind = kindOf(thing);
  const held = watches.keysOf(screen).filter((k) => k.startsWith(`${kind}\0`));
  return !held.includes(keyOf(thing)) && held.length >= PHONE_LIMITS[kind];
}

// A renamed file keeps its record's id, so the same name can come to mean another place.
const places = new Map<string, { realPath: string; stop: () => void; tell: (change: { gone: boolean }) => void }>();

export function watchArtifact(thing: WatchedThing, realPath: string, screen: number): void {
  const key = keyOf(thing);
  watches.add(key, screen, (screens) => {
    const tell = ({ gone }: { gone: boolean }) => emit?.({ ...thing, kind: 'relDir' in thing ? 'list' : gone ? 'remove' : 'edit', by: 'external' }, screens());
    places.set(key, { realPath, stop: watchPath(realPath, kindOf(thing), tell), tell });
    return () => { places.get(key)?.stop(); places.delete(key); };
  });
  const place = places.get(key)!;
  if (place.realPath === realPath) return;
  place.stop();
  places.set(key, { ...place, realPath, stop: watchPath(realPath, kindOf(thing), place.tell) });
}

export const unwatchArtifact = (thing: WatchedThing, screen: number): void => watches.remove(keyOf(thing), screen);
/** The window or phone went away, or its page reloaded, without saying so. */
export const dropArtifactWatches = (screen: number): void => watches.drop(screen);
export const stopArtifactWatches = (): void => watches.clear();
