// sync-problems.ts — which synced projects need a person (owner deck project-copy-3 Q-1: "a quiet mark under the project, and a list").
// DATA ONLY. The engine keeps a short list per project (memory only); this window reads it once when the Mesh is on, again whenever main says "ask again", and shows nothing when the Mesh is off or has nothing to say.
// WHY one shared store and not a read per row: a Resume list can hold a thousand rows, and each would otherwise ask (review rule: data several surfaces read is one store).
import { useSyncExternalStore } from 'react';
import type { MeshSyncProblemProject } from '../../shared/mesh-devices-types';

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

/** Which read is the newest. WHY (review): every change event starts a read, and a slower earlier one must never land after a newer one and put old data back. */
let latest = 0;
/** Ask the engine again. A failure or refusal is logged and the LAST answer stays (a blip must not hide real problems; an invented cause is never drawn); only a successful, newest answer replaces it. */
export async function refreshSyncProblems(): Promise<void> {
  const mesh = typeof window === 'undefined' ? undefined : window.claude?.mesh;
  if (!mesh?.syncProblems) return;
  const mine = ++latest;
  try {
    const r = await mesh.syncProblems();
    if (mine !== latest) return;
    if (!r?.ok) { console.warn('[sync-problems] the engine did not give a list; keeping the last one'); return; }
    if (r.projects.length === 0) { set(EMPTY); return; }
    // WHY the device list is asked only when a problem names a device: a quiet app pays nothing. A name that cannot be found leaves the unnamed sentence (never the hex id).
    const deviceNames = new Map<string, string>();
    if (r.projects.some((p) => p.items.some((i) => i.device))) {
      try { for (const d of (await mesh.state())?.devices ?? []) deviceNames.set(d.id.slice(0, 8), d.name); } catch (cause) { console.warn('[sync-problems] could not read the device names', cause); }
    }
    if (mine !== latest) return;
    set({ projects: r.projects, canResetup: r.canResetup, folders: new Set(r.projects.map((p) => pathKey(p.folder))), chatIds: new Set(r.projects.flatMap((p) => p.chatIds ?? [])), deviceNames });
  } catch (cause) { console.warn('[sync-problems] could not read the list; keeping the last one', cause); }
}

function start(): void {
  if (started) return;
  const mesh = typeof window === 'undefined' ? undefined : window.claude?.mesh;
  if (!mesh?.syncProblems) return;
  started = true;
  // WHY also the chat list's own change signal (the one the Resume list listens to): a chat newly attached to a project that already has a problem changes `chatIds`, not the attention list. No timer, no per-row work: one shared read.
  const offA = mesh.onSyncProblemsChanged?.(() => { void refreshSyncProblems(); });
  const offB = mesh.onNoticesChanged?.(() => { void refreshSyncProblems(); });
  unsub = () => { offA?.(); offB?.(); };
  void refreshSyncProblems();
}

/** Tests only: forget everything so the next reader starts fresh. */
export function resetSyncProblems(): void { unsub?.(); unsub = null; started = false; snap = EMPTY; latest++; }

export function useSyncProblems(): Snapshot { return useSyncExternalStore(subscribe, () => snap, () => EMPTY); }
