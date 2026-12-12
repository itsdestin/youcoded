// sync-problems.ts — which synced projects need a person (owner deck project-copy-3 Q-1: "a quiet mark under the project, and a list").
// DATA ONLY. The engine keeps a short list per project (memory only); this window reads it once when the Mesh is on, again whenever main says "ask again", and shows nothing when the Mesh is off or has nothing to say.
// WHY one shared store and not a read per row: a Resume list can hold a thousand rows, and each would otherwise ask (review rule: data several surfaces read is one store).
import { useSyncExternalStore } from 'react';
import type { MeshSyncProblemProject } from '../../shared/mesh-devices-types';

// `names` is built once per answer (not per render) so a thousand rows share one Set
interface Snapshot { projects: readonly MeshSyncProblemProject[]; canResetup: boolean; names: ReadonlySet<string> }
const EMPTY: Snapshot = { projects: [], canResetup: false, names: new Set() };
let snap: Snapshot = EMPTY;
const subs = new Set<() => void>();
let started = false;
let unsub: (() => void) | null = null;
const subscribe = (cb: () => void): (() => void) => { subs.add(cb); start(); return () => { subs.delete(cb); }; };

/** The last path segment, slashes of either kind: how a Resume row names its project. */
export const folderName = (p: string): string => p.replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop() ?? '';

function set(next: Snapshot): void { snap = next; for (const s of subs) s(); }

/** Ask the engine again. Any failure or refusal reads as "nothing to show" and is logged, never drawn as an invented cause. */
export async function refreshSyncProblems(): Promise<void> {
  const mesh = typeof window === 'undefined' ? undefined : window.claude?.mesh;
  if (!mesh?.syncProblems) return;
  try {
    const r = await mesh.syncProblems();
    set(r?.ok && r.projects.length > 0 ? { projects: r.projects, canResetup: r.canResetup, names: new Set(r.projects.map((p) => folderName(p.folder))) } : EMPTY);
  } catch (cause) { console.warn('[sync-problems] could not read the list', cause); set(EMPTY); }
}

function start(): void {
  if (started) return;
  const mesh = typeof window === 'undefined' ? undefined : window.claude?.mesh;
  if (!mesh?.syncProblems) return;
  started = true;
  unsub = mesh.onSyncProblemsChanged?.(() => { void refreshSyncProblems(); }) ?? null;
  void refreshSyncProblems();
}

/** Tests only: forget everything so the next reader starts fresh. */
export function resetSyncProblems(): void { unsub?.(); unsub = null; started = false; snap = EMPTY; }

export function useSyncProblems(): Snapshot { return useSyncExternalStore(subscribe, () => snap, () => EMPTY); }
