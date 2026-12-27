// sync-problems.ts — which synced projects need a person (owner deck project-copy-3 Q-1: "a quiet mark under the project, and a list").
// DATA ONLY. The engine keeps a short list per project (memory only); this window reads it once when the Mesh is on, again whenever main says "ask again", and shows nothing when the Mesh is off or has nothing to say.
// WHY one shared store and not a read per row: a Resume list can hold a thousand rows, and each would otherwise ask (review rule: data several surfaces read is one store).
import { useSyncExternalStore } from 'react';
import type { MeshSyncProblemProject } from '../../shared/mesh-devices-types';
import { QUIET_PROBLEMS } from '../components/mesh/mesh-words';

// `folders` (normalised full locations) is built once per answer (not per render) so a thousand rows share one Set
interface Snapshot { projects: readonly MeshSyncProblemProject[]; canResetup: boolean; folders: ReadonlySet<string>; /** chats (exact ids) that belong to a project with a problem */ chatIds: ReadonlySet<string>; /** device id prefix (8 hex digits) -> the device's name, for the sentences that name a device */ deviceNames: ReadonlyMap<string, string> }
const EMPTY: Snapshot = { projects: [], canResetup: false, folders: new Set(), chatIds: new Set(), deviceNames: new Map() };
let snap: Snapshot = EMPTY;
const subs = new Set<() => void>();
let started = false;
let unsub: (() => void) | null = null;
const subscribe = (cb: () => void): (() => void) => { subs.add(cb); start(); return () => { subs.delete(cb); }; };

/** A project's full location, compared by value: slashes of either kind, no trailing slash, and a Windows drive letter in one case.
 *  WHY the whole path and not the last segment: two different projects can share a name, and a mark on the wrong one is a quiet wrong answer. A row from another device whose path is that device's own simply does not match, so it shows no mark. */
export const pathKey = (p: string): string => { const q = p.replace(/\\/g, '/').replace(/\/+$/, ''); return /^[A-Za-z]:/.test(q) ? q[0].toLowerCase() + q.slice(1) : q; };

function set(next: Snapshot): void { snap = next; for (const s of subs) s(); }

/** Reads are numbered. `applied` is the number of the read whose answer is on screen. WHY (review): a read may be applied unless a NEWER one already was, so a slow older read never puts old data back,
 *  but a good older read still lands when the newer one failed (otherwise a real "all clear" would be missed until some later event). */
let latest = 0;
let applied = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
/** After a failed read: ask once more shortly (never a chain; cleared when the window stops listening). */
export const RETRY_AFTER_MS = 2_000;
const clearRetry = (): void => { if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; } };
/** Ask the engine again. A failure or refusal is logged and the LAST answer stays (a blip must not hide real problems; an invented cause is never drawn); a successful answer replaces it unless a newer one already did. */
export async function refreshSyncProblems(isRetry = false): Promise<void> {
  const mesh = typeof window === 'undefined' ? undefined : window.claude?.mesh;
  if (!mesh?.syncProblems) return;
  const mine = ++latest;
  const failedRead = (): void => {
    if (isRetry || retryTimer || !started) return;
    retryTimer = setTimeout(() => { retryTimer = null; void refreshSyncProblems(true); }, RETRY_AFTER_MS);
  };
  try {
    const r = await mesh.syncProblems();
    if (!r?.ok) { console.warn('[sync-problems] the engine did not give a list; keeping the last one'); failedRead(); return; }
    if (mine < applied) return;
    if (r.projects.length === 0) { applied = mine; set(EMPTY); return; }
    // WHY the device list is asked only when a problem names a device: a quiet app pays nothing. A name that cannot be found leaves the unnamed sentence (never the hex id).
    const deviceNames = new Map<string, string>();
    if (r.projects.some((p) => p.items.some((i) => i.device))) {
      try { for (const d of (await mesh.state())?.devices ?? []) deviceNames.set(d.id.slice(0, 8), d.name); } catch (cause) { console.warn('[sync-problems] could not read the device names', cause); }
    }
    if (mine < applied) return;
    applied = mine;
    // WHY quiet ones get no mark: "Sync problem" is for what a person must act on; a device that is merely off is said on the project's own label
    const act = r.projects.filter((p) => p.items.some((i) => !QUIET_PROBLEMS.has(i.reason)));
    set({ projects: r.projects, canResetup: r.canResetup, folders: new Set(act.map((p) => pathKey(p.folder))), chatIds: new Set(act.flatMap((p) => p.chatIds ?? [])), deviceNames });
  } catch (cause) { console.warn('[sync-problems] could not read the list; keeping the last one', cause); failedRead(); }
}

function start(): void {
  if (started) return;
  const mesh = typeof window === 'undefined' ? undefined : window.claude?.mesh;
  if (!mesh?.syncProblems) return;
  started = true;
  // WHY also the chat list's own change signal (the one the Resume list listens to): a chat newly attached to a project that already has a problem changes `chatIds`, not the attention list. No timer, no per-row work: one shared read.
  const offA = mesh.onSyncProblemsChanged?.(() => { void refreshSyncProblems(); });
  const offB = mesh.onNoticesChanged?.(() => { void refreshSyncProblems(); });
  unsub = () => { offA?.(); offB?.(); clearRetry(); };
  void refreshSyncProblems();
}

/** Tests only: forget everything so the next reader starts fresh. */
export function resetSyncProblems(): void { unsub?.(); unsub = null; clearRetry(); started = false; snap = EMPTY; latest++; applied = latest; }

export function useSyncProblems(): Snapshot { return useSyncExternalStore(subscribe, () => snap, () => EMPTY); }
