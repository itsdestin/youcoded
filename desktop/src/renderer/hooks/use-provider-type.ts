// Which provider a native session's model belongs to: it decides whose plan the status-bar
// chips and /usage report.
import { useEffect, useState } from 'react';
import { REMOTE_RECONNECTED_EVENT } from '../remote-events';

interface ProviderRow { id: string; type: string; label: string; ready: boolean }
interface CatalogRow { id: string; providerId: string; label: string }

// One load per page of both lists, held until invalidateProviderTypeCache() (ChatGPT card,
// providers screen, App's status feed): a sign-in adds rows.
type Lists = { providers: ProviderRow[]; catalog: CatalogRow[] };
let cache: Lists | null = null;
let inflight: Promise<Lists> | null = null;
// Bumped on every invalidation. Reads overlap, and the slowest (pre-sign-in) reply must not
// win: each read discards its answer if the count moved.
let generation = 0;
// Mounted hooks, told to re-read after an invalidation.
const listeners = new Set<() => void>();
// Model ids that already earned their one miss-triggered refetch (below).
const refetchedMisses = new Set<string>();

/** Forget the cached lists and make every mounted hook re-read. Call after anything that adds
*  or removes a provider or its models. */
export function invalidateProviderTypeCache(): void {
  cache = null;
  inflight = null;
  generation++;
  // Every id gets its one miss refetch back.
  refetchedMisses.clear();
  for (const fn of Array.from(listeners)) fn();
}

/** Read both lists, keeping the answer only if nothing invalidated meanwhile. */
function fetchLists(): Promise<Lists> {
  const startedAt = generation;
  let failed = false;
  return Promise.all([
    window.claude.providers.list().catch(() => { failed = true; return []; }),
    window.claude.providers.catalog().catch(() => { failed = true; return []; }),
  ]).then(([providers, catalog]) => {
    const next: Lists = {
      providers: Array.isArray(providers) ? providers as ProviderRow[] : [],
      catalog: Array.isArray(catalog) ? catalog as CatalogRow[] : [],
    };
    // A stale reply is returned but never cached; nor is a failed read, or one lost request
    // would mean "no providers".
    if (startedAt === generation) {
      if (failed) inflight = null;
      else cache = next;
    }
    return next;
  });
}

async function load(): Promise<Lists> {
  if (cache) return cache;
  if (!inflight) inflight = fetchLists();
  return inflight;
}

/** Re-read without blanking the cache: a stale answer beats /usage falling back to Claude's
*  numbers meanwhile. */
function refetch(): Promise<Lists> {
  generation++;
  inflight = fetchLists();
  return inflight;
}

let reconnectHooked = false;
/** After a remote reconnect, lists that never loaded are read again and every mounted hook
 *  re-resolves; lists that did load are kept. Registered once per page, not per hook. */
function hookReconnectOnce(): void {
  if (reconnectHooked || typeof window === 'undefined') return;
  reconnectHooked = true;
  window.addEventListener(REMOTE_RECONNECTED_EVENT, () => { if (!cache) invalidateProviderTypeCache(); });
}

/** Synchronous read for non-React callers; null until the lists have loaded. Prefer the
*  session's own `providerType`; the catalog lookup is the fallback. */
export function resolveProviderType(
  modelId: string | null | undefined,
  providerType?: string | null,
): string | null {
  if (providerType) return providerType;
  if (!modelId || !cache) return null;
  const rows = cache.catalog.filter((m) => m.id === modelId);
  // Ambiguous ids (models.dev `openai` lists the ChatGPT plan's ids) read as unknown: wrong
  // plan numbers are worse than none.
  const types = new Set<string>();
  for (const r of rows) {
    const t = cache.providers.find((x) => x.id === r.providerId)?.type;
    if (t) types.add(t);
  }
  return types.size === 1 ? [...types][0] : null;
}

/** Lists loaded and the id is absent: earns one refetch. */
function isMiss(modelId: string | null | undefined): boolean {
  return !!modelId && !!cache && !cache.catalog.some((m) => m.id === modelId);
}

/** The provider type behind a native session's model; null for Claude Code, unknown or
*  ambiguous ids, and before the lists load. Pass SessionInfo.providerType when known. */
export function useModelProviderType(
  modelId: string | null | undefined,
  providerType?: string | null,
  paused = false,
): string | null {
  const [type, setType] = useState<string | null>(() => resolveProviderType(modelId, providerType));
  useEffect(() => {
    // Stamped: nothing to look up or listen for.
    if (providerType) { setType(providerType); return; }
    // Paused (hidden tab, performance.md rule 2): hold the last answer, no reads.
    if (paused || !modelId) { if (!modelId) setType(null); return; }
    hookReconnectOnce();
    let alive = true;
    const read = () => {
      void load().then(() => {
        if (!alive) return;
        // ONE refetch per missing id, reset only by invalidation.
        if (isMiss(modelId) && !refetchedMisses.has(modelId!)) {
          refetchedMisses.add(modelId!);
          void refetch().then(() => { if (alive) setType(resolveProviderType(modelId)); });
          return;
        }
        setType(resolveProviderType(modelId));
      });
    };
    listeners.add(read);
    read();
    // Without this every closed session leaves a callback behind.
    return () => { alive = false; listeners.delete(read); };
  }, [modelId, providerType, paused]);
  return providerType ?? type;
}
