// Which tracked files are gone from disk: one module-level cache per project root (an `rm`
// emits no event, so only artifacts:check-existence knows). To avoid rows flashing:
//  1. an entry is never cleared before its replacement arrives;
//  2. a consumer reads the last answer synchronously on first render.
// `known` is false only before a project's first check; callers hold the list blank then.

import { useEffect, useRef, useState } from 'react';
import { canonicalize } from '../../shared/artifacts/canonicalize';

const EMPTY: ReadonlySet<string> = new Set<string>();

interface Entry {
  /** Replaced wholesale, never emptied in advance. */
  missing: ReadonlySet<string>;
  /** False until the first check SETTLED (ok or not). */
  known: boolean;
  /** Ids of the check in flight, to coalesce identical requests. */
  inFlight: string | null;
}

const cache = new Map<string, Entry>();
const subs = new Map<string, Set<() => void>>();

/** Cache key, so spellings of one folder (drive case, trailing slash) share an answer. The
*  IPC call keeps the caller's spelling. */
function keyFor(root: string): string {
  return canonicalize(root, null);
}

function notify(key: string): void {
  for (const cb of subs.get(key) ?? []) cb();
}

function entryFor(key: string): Entry {
  let e = cache.get(key);
  if (!e) { e = { missing: EMPTY, known: false, inFlight: null }; cache.set(key, e); }
  return e;
}

/** Test seam. */
export function __resetMissingArtifactsCache(): void {
  cache.clear();
  subs.clear();
}

/** The ids main can answer for. A file found on disk (opened from chat, not yet recorded) has a path as
*  its id, which main would report as missing. */
export function checkableArtifactIds(records: readonly { id: string; discovered?: boolean }[]): string[] {
  return records.filter((a) => !a.discovered).map((a) => a.id);
}

/** Ask main which of `ids` are gone and publish to every consumer of this root. */
export async function refreshMissingArtifacts(root: string, ids: string[]): Promise<void> {
  if (!root || ids.length === 0) return;
  const key = keyFor(root);
  const request = ids.join(',');
  const entry = entryFor(key);
  if (entry.inFlight === request) return;
  entry.inFlight = request;
  try {
    const res: any = await window.claude?.artifacts?.checkExistence?.(root, ids);
    if (res?.ok) {
      const next = new Set<string>(res.missingIds ?? []);
      // Ids not asked about keep their verdict: drawer and badge check different sets.
      const asked = new Set(ids);
      for (const id of entry.missing) if (!asked.has(id)) next.add(id);
      entry.missing = next;
    }
    // `known` flips even on failure or an unsupported surface, or the list stays blank forever.
    entry.known = true;
    notify(key);
  } catch {
    entry.known = true;
    notify(key);
  } finally {
    if (entry.inFlight === request) entry.inFlight = null;
  }
}

/** The verdict for a root, refreshed when the CONTENT of `ids` changes. `enabled: false`
*  subscribes without checking. */
export function useMissingArtifacts(
  root: string | null | undefined,
  ids: string[],
  enabled = true
): { missingIds: ReadonlySet<string>; known: boolean } {
  const [, force] = useState(0);
  const key = root ? keyFor(root) : '';
  const idsKey = ids.join(',');
  // The array is rebuilt every render; only its content drives the effect.
  const idsRef = useRef(ids);
  idsRef.current = ids;

  useEffect(() => {
    if (!key) return;
    let s = subs.get(key);
    if (!s) { s = new Set(); subs.set(key, s); }
    const set = s;
    const cb = () => force((n) => n + 1);
    set.add(cb);
    return () => {
      set.delete(cb);
      if (set.size === 0) subs.delete(key);
    };
  }, [key]);

  useEffect(() => {
    if (!root || !enabled) return;
    void refreshMissingArtifacts(root, idsRef.current);
  }, [root, idsKey, enabled]);

  const entry = key ? cache.get(key) : undefined;
  return { missingIds: entry?.missing ?? EMPTY, known: entry?.known ?? false };
}
