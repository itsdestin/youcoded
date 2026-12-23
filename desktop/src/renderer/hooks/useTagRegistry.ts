// Live view of the tag registry; refetches on tags:changed.
import { announceFailed } from '../utils/announce';
import { useCallback, useEffect, useMemo, useSyncExternalStore } from 'react';
import type { TagRecord, TagColor } from '../../shared/tags';
import { REMOTE_RECONNECTED_EVENT } from '../remote-events';
import { plainMessage } from '../utils/ipc-error';

export interface TagRegistryApi {
  tags: TagRecord[];                 // non-deleted; includes archived
  byId: Map<string, TagRecord>;
  loading: boolean;
  /** Why the LAST read failed, or null. `tags` keeps the last good list. */
  error: string | null;
  reload: () => void;
  create: (label: string, color: TagColor) => Promise<TagRecord | null>;
  update: (id: string, patch: { label?: string; color?: TagColor; archived?: boolean }) => Promise<void>;
  remove: (id: string) => Promise<void>;
}

// One module-level store: per-consumer loads made tags pop in and re-drew every list.
interface Snap { tags: TagRecord[]; byId: Map<string, TagRecord>; loading: boolean; error: string | null }
let snap: Snap = { tags: [], byId: new Map(), loading: true, error: null };
const subs = new Set<() => void>();
let started = false;
let offPush: (() => void) | null = null;
// Only the NEWEST read may publish (answers can return out of order; test reset bumps it too).
let gen = 0;
// Generation of the pending read, or 0, so a refresh can reuse it.
let inFlight = 0;

function sameTags(a: TagRecord[], b: TagRecord[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  // Small plain JSON: comparing text is exact and cheap.
  for (let i = 0; i < a.length; i++) if (JSON.stringify(a[i]) !== JSON.stringify(b[i])) return false;
  return true;
}

function publish(next: Partial<Snap>) {
  // Publish only on a real change: surfaces re-read on open, and an equal list must redraw
  // nothing.
  const patch: Partial<Snap> = { ...next };
  if (patch.tags && sameTags(patch.tags, snap.tags)) delete patch.tags;
  const changed = (Object.keys(patch) as (keyof Snap)[]).some((k) => patch[k] !== snap[k]);
  if (!changed) return;
  const tags = patch.tags ?? snap.tags;
  snap = { ...snap, ...patch, byId: patch.tags ? new Map(tags.map((t) => [t.id, t])) : snap.byId };
  for (const s of subs) s();
}

function load() {
  const mine = ++gen;
  inFlight = mine;
  const settle = (next: Partial<Snap>) => {
    if (mine !== gen) return; // a newer read (or a reset) superseded this one
    inFlight = 0;
    publish(next);
  };
  // Optional-chained so a missing namespace resolves [] instead of throwing in render.
  // A failed read is an ERROR, not []: hosts answer {ok:false,error}, and showing "No tags
  // yet" to someone with tags would be false.
  Promise.resolve(window.claude?.tags?.list?.() ?? [])
    // A failed re-read keeps what is on screen.
    .then((list: unknown) => {
      if (Array.isArray(list)) { settle({ tags: list as TagRecord[], error: null, loading: false }); return; }
      const reason = (list as { error?: unknown } | null | undefined)?.error;
      settle({ error: typeof reason === 'string' && reason ? reason : 'the answer could not be read', loading: false });
    })
    .catch((e: unknown) => settle({ error: plainMessage(e), loading: false }));
}

/**
* Re-read in the background, keeping what is shown. List surfaces call this on open: the
* store otherwise reads once at app start, and a sync pull from another device sends no
* tags:changed push.
*/
export function refreshTagRegistry() {
  if (!started) return; // the first subscriber's read is about to happen anyway
  if (inFlight) return;  // a read already on its way is as fresh as a new one
  load();
}

function subscribe(cb: () => void) {
  subs.add(cb);
  if (!started) {
    started = true;
    load();
    const off = window.claude?.on?.tagsChanged?.(() => load());
    // One reconnect listener for the store, never removed: it lives as long as the page.
    window.addEventListener(REMOTE_RECONNECTED_EVENT, load);
    offPush = () => {
      if (typeof off === 'function') off();
      window.removeEventListener(REMOTE_RECONNECTED_EVENT, load);
    };
  } else if (snap.error && !inFlight) {
    // The first read can land before main starts the registry; a new consumer retries while the
    // store holds an error.
    load();
  }
  return () => { subs.delete(cb); };
}

/** Test-only: forget the loaded registry so each test starts cold. */
export function __resetTagRegistryForTests() {
  offPush?.(); offPush = null; started = false; subs.clear();
  gen++; inFlight = 0; // any answer still in flight now belongs to a dead store
  snap = { tags: [], byId: new Map(), loading: true, error: null };
}

// A dropped request over remote REJECTS; turn it into the ok:false answer callers handle.
async function settle(call: () => Promise<any>): Promise<any> {
  try { return await call(); } catch (error) { return { ok: false, error }; } // benign: becomes an ok:false answer, announced by the caller
}

export function useTagRegistry(opts?: { refreshOnMount?: boolean }): TagRegistryApi {
  const s = useSyncExternalStore(subscribe, () => snap);
  const refreshOnMount = !!opts?.refreshOnMount;
  // refreshOnMount: a list surface re-reads on open.
  useEffect(() => { if (refreshOnMount) refreshTagRegistry(); }, [refreshOnMount]);
  const create = useCallback(async (label: string, color: TagColor) => {
    const res: any = await settle(() => window.claude.tags.create(label, color));
    load();
    // A refused create must say so.
    if (!res?.ok) announceFailed('create the tag', res?.error);
    return res?.ok ? (res.tag as TagRecord) : null;
  }, []);
  const update = useCallback(async (id: string, patch: { label?: string; color?: TagColor; archived?: boolean }) => {
    const res: any = await settle(() => window.claude.tags.update(id, patch)); load();
    // Only when the host said no; the re-read restores the true name/colour.
    if (res && res.ok === false) announceFailed('save the tag', res.error);
  }, []);
  const remove = useCallback(async (id: string) => {
    const res: any = await settle(() => window.claude.tags.delete(id)); load();
    if (res && res.ok === false) announceFailed('delete the tag', res.error);
  }, []);
  return useMemo(() => ({ ...s, reload: load, create, update, remove }), [s, create, update, remove]);
}
