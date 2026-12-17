// Small helpers several files of this folder share.
import path from 'node:path';

/** Run `fn` after `ms`; answers a cancel. WHY it never keeps the app open: everything waited for here is optional once the app is closing. */
export function later(fn: () => void, ms: number): () => void {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
}

/** `work`, or `null` when it takes longer than `ms`; the work itself goes on. */
export async function atMost<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let cancel = (): void => undefined;
  try { return await Promise.race([work, new Promise<null>((resolve) => { cancel = later(() => resolve(null), ms); })]); }
  finally { cancel(); }
}

/** Is `target` the folder `root`, or anything in it? Compares the paths as given: resolve or follow links first where that matters. */
export function isInside(root: string, target: string): boolean {
  const way = path.relative(root, target);
  return !path.isAbsolute(way) && way.split(path.sep)[0] !== '..'; // absolute = another drive (Windows)
}

/** Is there a process (or, for a negative number, a process group) with this id? One we may not signal is there too. */
export function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}
