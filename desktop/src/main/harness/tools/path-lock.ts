/**
 * One async chain per file path, so two calls on the SAME file never interleave
 * their read-check-write: with async fs, two parallel edits could both pass the
 * fingerprint check and one silently overwrite the other. The entry is dropped
 * once its last operation settles.
 */
const chains = new Map<string, Promise<unknown>>();

export function withPathLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = chains.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  chains.set(key, next);
  void next.then(
    () => { if (chains.get(key) === next) chains.delete(key); },
    () => { if (chains.get(key) === next) chains.delete(key); },
  );
  return next;
}

/** Test-only: how many paths currently hold a chain. */
export function __pathLocksHeld(): number {
  return chains.size;
}
