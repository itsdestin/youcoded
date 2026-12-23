// Which conversations a phone receives live; the rest it knows from per-session summaries
// (hooks/useSessionSummaries.ts). Watching 3 (current and two before) limits streams over a
// mobile link; a dropped one keeps what was drawn and catches up with what it missed. Pure.
export const WATCH_LIMIT = 3;

interface WatchChange {
  /** Newly watched: the caller must fill it (`session:open`). */
  added: boolean;
  /** Least recent first: the caller must tell the computer (`session:unwatch`). */
  evicted: string[];
}

export interface WatchSet {
  /** Watch it, most recent first, dropping the oldest over the limit. */
  touch(id: string): WatchChange;
  /** Ended: the computer already forgot it. */
  forget(id: string): void;
  has(id: string): boolean;
  /** Most recent first. */
  ids(): string[];
  /** Connection lost: the computer forgot every watch. */
  clear(): void;
}

export function createWatchSet(limit: number = WATCH_LIMIT): WatchSet {
  // Most recent LAST: delete + add keeps insertion order as recency.
  const order = new Set<string>();
  return {
    touch(id) {
      const had = order.has(id);
      order.delete(id);
      order.add(id);
      const evicted: string[] = [];
      while (order.size > limit) {
        const oldest = order.values().next().value as string;
        order.delete(oldest);
        evicted.push(oldest);
      }
      return { added: !had, evicted };
    },
    forget(id) { order.delete(id); },
    has: (id) => order.has(id),
    ids: () => [...order].reverse(),
    clear() { order.clear(); },
  };
}
