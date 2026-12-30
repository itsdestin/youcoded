// Counts the file-system calls a test world's devices have started and not finished, for the world's "is anything still running" check.
// WHY this exists: process.getActiveResourcesInfo() does NOT list file-system requests made through fs.promises (measured in service-world: a chain of 40 awaited
// calls was still running after the world called itself quiet in 291 of 300 trials), so a virtual-clock step could be taken over file writes that had not finished
// and a test then looked at state that was about to change.
// WHY the store's own file door is wrapped instead of an async hook (tried first): an async hook with `init` is called for every promise in the process; the
// fourteen-device flood test (now replicator-late-asker) then ran for hours at full speed without finishing. Wrapping `Fs` costs nothing per promise and counts exactly what the product writes.
import type { FileLike, Fs } from '../../src/main/mesh/store/fsio';

/** How many calls through the wrapped file doors have started and not finished (all worlds of this test file). */
let inFlight = 0;
export const fileSystemInFlight = (): number => inFlight;

// (a waiter is woken the moment the count reaches zero, so the world need not poll with a timer: polling every 2 ms made the fourteen-device flood test four times slower)
let waiters: Array<() => void> = [];
/** Resolves when no counted call is running (at once if none is), or after `ms` real milliseconds, whichever is first. */
export const fileSystemQuiet = (ms: number): Promise<void> => new Promise<void>((resolve) => {
  if (inFlight === 0) { resolve(); return; }
  const t = setTimeout(done, ms); function done(): void { clearTimeout(t); resolve(); }
  waiters.push(done);
});
export const counted = <T>(p: Promise<T>): Promise<T> => { inFlight++; return p.finally(() => { if (--inFlight === 0) { const w = waiters; waiters = []; for (const f of w) f(); } }); };

const countedFile = (f: FileLike): FileLike => ({
  write: (b, pos) => counted(f.write(b, pos)),
  read: (pos, len) => counted(f.read(pos, len)),
  size: () => counted(f.size()),
  truncate: (len) => counted(f.truncate(len)),
  sync: () => counted(f.sync()),
  close: () => counted(f.close()),
});

/** The same file door, with every call counted while it runs. It changes nothing else. */
export const countingFs = (inner: Fs): Fs => ({
  open: async (p, o) => countedFile(await counted(inner.open(p, o))),
  readFile: (p) => counted(inner.readFile(p)),
  readdir: (p) => counted(inner.readdir(p)),
  exists: (p) => counted(inner.exists(p)),
  mkdir: (p) => counted(inner.mkdir(p)),
  rename: (a, b) => counted(inner.rename(a, b)),
  unlink: (p) => counted(inner.unlink(p)),
  fsyncDir: (p) => counted(inner.fsyncDir(p)),
});
