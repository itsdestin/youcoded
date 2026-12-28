// project-copy.ts — what this window knows about "copy this chat's project to this device" (the engine copies in the background; this is DATA ONLY, nothing here draws).
//
// WHY a store keyed by CHAT and not by tab (owner deck mesh-sync-project-copy-2, S-6): the copy carries on when the person leaves or closes the chat, and reopening it (also after an app restart, when the
// engine continues the copy by itself) must show the strip again at the point the copy has reached. The engine's events name the chat (mesh-devices-types.ts MeshFetchEvent), so the window can follow copies it
// never started. A copy's latest state is also asked for once (`fetchProjectActive`) so a window opened later starts from the truth.
import { useSyncExternalStore } from 'react';
import type { MeshFetchEvent, MeshFetchFailure } from '../../shared/mesh-devices-types';

/** What the strip shows. `stopped` = the person pressed Stop (one grey line); `failed` = anything else that ended it (the app's red notice). `done` = every file is here. */
type CopyPhase = 'preparing' | 'downloading' | 'checking' | 'placing' | 'waiting' | 'done' | 'stopped' | 'failed';
export interface CopyView {
  chat: string; job: string; phase: CopyPhase;
  bytesDone: number; bytesTotal: number;
  /** the other device's name: known from the events while waiting, and from the confirmation otherwise */
  holderName: string | null;
  /** the project's name (from the confirmation, or from the folder the copy ended in) */
  name: string | null;
  failure?: MeshFetchFailure;
  /** behind another copy: not started */
  queued?: boolean;
  /** files that run programs and were NOT applied (they wait for a yes that is not designed yet) */
  held: string[];
  /** the folder the project now has on this device, once done */
  folder?: string;
  /** after `done`: `waiting-reply` = not switched yet; `reply-wait` = a reply is running here; `waiting-move` = one runs on the other device (the chat moves here when it ends); `manual` = a native chat, not switched by itself; `failed` = the chat stays usable as it was; `lost` = it could not be reopened either (the text is saved) */
  switching?: 'waiting-move' | 'waiting-reply' | 'reply-wait' | 'switching' | 'failed' | 'lost' | 'manual';
}
const views = new Map<string, CopyView>();
const subs = new Set<() => void>();
let version = 0;
const emit = (): void => { version++; for (const s of subs) s(); };
const subscribe = (cb: () => void): (() => void) => { subs.add(cb); return () => { subs.delete(cb); }; };

/** Facts the window learns at the confirmation (the engine's events do not carry them). */
const meta = new Map<string, { name: string | null; holderName: string | null }>();
export function rememberCopyMeta(chat: string, m: { name: string | null; holderName: string | null }): void { meta.set(chat, m); }

/** Copies running on ANOTHER device (the chat is being sent there): chat -> that device, so Stop reaches it. */
const there = new Map<string, string>();
export function noteCopyThere(chat: string, device: string): void { there.set(chat, device); }
export const copyingThere = (chat: string): string | undefined => there.get(chat);

/** Jobs the window gave up on (the chat could not be opened after the copy started): their late events must not draw a strip. */
const ignored = new Set<string>();
/** Cancel's aftermath for a copy that has no chat to show it on (review S7): take its strip away and ignore its late events. */
export function abandonCopy(chat: string, job: string): void { ignored.add(job); dismissCopy(chat); }
/** A copy known only from "the project is here now" (a copy finished while no window was open, or the app restarted): shown finished so the chat switches. */
export function markDoneHere(chat: string, name: string): void {
  if (views.has(chat)) return;
  views.set(chat, { chat, job: '', phase: 'done', bytesDone: 0, bytesTotal: 0, holderName: null, name, held: [], switching: 'waiting-reply' });
  emit();
}

const baseName = (p: string): string => p.replace(/\\/g, '/').split('/').filter(Boolean).pop() ?? p;

/** Apply one engine event. Events with no chat (never expected) are ignored: there is nothing to show them on. */
export function noteCopyEvent(e: MeshFetchEvent): void {
  if (!e.chat || ignored.has(e.job)) return;
  const prev = views.get(e.chat);
  const m = meta.get(e.chat);
  if (e.type === 'progress') {
    // WHY the bytes never go back: while waiting the engine repeats the last real numbers, and a late event from before a wait must not make the bar jump to 0
    const keep = prev && prev.job === e.job && prev.phase !== 'done' && prev.phase !== 'stopped' && prev.phase !== 'failed';
    const done = keep && e.bytesTotal === prev.bytesTotal ? Math.max(prev.bytesDone, e.bytesDone) : e.bytesDone;
    views.set(e.chat, { chat: e.chat, job: e.job, phase: e.phase, bytesDone: done, bytesTotal: e.bytesTotal || (keep ? prev.bytesTotal : 0), holderName: e.holderName ?? prev?.holderName ?? m?.holderName ?? null, name: prev?.name ?? m?.name ?? null, held: [], ...(e.queued ? { queued: true } : {}) });
  } else if (e.type === 'done') {
    views.set(e.chat, { chat: e.chat, job: e.job, phase: 'done', bytesDone: prev?.bytesTotal ?? 0, bytesTotal: prev?.bytesTotal ?? 0, holderName: prev?.holderName ?? m?.holderName ?? null, name: m?.name ?? prev?.name ?? baseName(e.folder), held: e.held, folder: e.folder, switching: 'waiting-reply' });
  } else {
    // a copy the person stopped is not a failure
    views.set(e.chat, { chat: e.chat, job: e.job, phase: e.failure.reason === 'cancelled' ? 'stopped' : 'failed', bytesDone: prev?.bytesDone ?? 0, bytesTotal: prev?.bytesTotal ?? 0, holderName: prev?.holderName ?? m?.holderName ?? null, name: prev?.name ?? m?.name ?? null, failure: e.failure, held: [] });
  }
  emit();
}
/** A copy just started by this window: show it at once (the first progress event follows). */
export function beginCopy(chat: string, job: string, bytesTotal: number): void {
  // WHY a finished state of this very job is kept (live run 9): a refusal can reach the window BEFORE the answer to "start" does; starting over as "preparing" would paint over it and the person would never see why nothing happened
  const prev = views.get(chat);
  if (prev && prev.job === job && (prev.queued || prev.phase === 'failed' || prev.phase === 'stopped' || prev.phase === 'done')) return;
  views.set(chat, { chat, job, phase: 'preparing', bytesDone: 0, bytesTotal, holderName: meta.get(chat)?.holderName ?? null, name: meta.get(chat)?.name ?? null, held: [] });
  emit();
}
/** Resolves when this chat's copy has ended: 'done' (every file is here) or 'ended' (stopped or failed). WHY a store subscription: the person may leave the chat and come back; the answer must not depend on a component staying mounted. */
export function whenCopyEnds(chat: string): Promise<'done' | 'ended'> {
  return new Promise((resolve) => {
    const look = (): boolean => {
      const v = views.get(chat);
      if (!v) { resolve('ended'); return true; }
      if (v.phase === 'done') { resolve('done'); return true; }
      if (v.phase === 'stopped' || v.phase === 'failed') { resolve('ended'); return true; }
      return false;
    };
    if (look()) return;
    const off = subscribe(() => { if (look()) off(); });
  });
}
/** A chat shown by a tab that carries no conversation id (a chat another device runs): the copy's strip is drawn in THAT tab. */
const sessionOfChat = new Map<string, string>();
export function bindCopySession(chat: string, sessionId: string): void { sessionOfChat.set(sessionId, chat); emit(); }
export const boundChat = (sessionId: string): string | null => sessionOfChat.get(sessionId) ?? null;
/** A press that is still asking the other devices has no job yet: its ring shows from the tap, and Stop means "do not start". */
const ASKING = 'asking:';
const stoppedAsks = new Set<string>();
let asks = 0;
export function askCopy(chat: string): string {
  const job = `${ASKING}${++asks}`;
  beginCopy(chat, job, 0);
  return job;
}
export const askStopped = (job: string): boolean => stoppedAsks.has(job);
/** True when this ring was only asking: there is nothing for the computer to cancel. */
export function stopAsking(copy: CopyView): boolean {
  if (!copy.job.startsWith(ASKING)) return false;
  stoppedAsks.add(copy.job); dismissCopy(copy.chat);
  return true;
}
/** Take the strip away (after the finished line has been shown, or a stop / failure was read). */
export function dismissCopy(chat: string): void { if (views.delete(chat)) emit(); }
export function setSwitching(chat: string, s: CopyView['switching'] | undefined): void {
  const v = views.get(chat); if (!v || v.switching === s) return;
  views.set(chat, { ...v, switching: s }); emit();
}
export const getCopy = (chat: string | null): CopyView | undefined => (chat ? views.get(chat) : undefined);
export const allCopies = (): CopyView[] => [...views.values()];

/** The copy of one chat, following changes. */
export function useProjectCopy(chat: string | null): CopyView | undefined {
  useSyncExternalStore(subscribe, () => version);
  return getCopy(chat);
}
/** Re-render whenever anything about any copy changes (the switcher looks at all of them). */
export function useCopyVersion(): number { return useSyncExternalStore(subscribe, () => version); }
/** Is any copy known at all? (the gate: with none, no strip is drawn and nothing is asked) */
export function useAnyCopy(): boolean {
  return useSyncExternalStore(subscribe, () => views.size > 0);
}

let installed = false;
/** Follow the engine: events from now on, and the copies already going (asked once). Safe to call many times. Returns nothing: it lives as long as the window. */
export function ensureCopyFeed(): void {
  if (installed) return;
  const mesh = typeof window === 'undefined' ? undefined : window.claude?.mesh;
  if (!mesh?.onFetchProjectEvent) return;
  installed = true;
  mesh.onFetchProjectEvent((e) => noteCopyEvent(e as MeshFetchEvent));
  // WHY a failed ask is only logged: no copy known then simply shows no strip, and the next event still arrives
  void mesh.fetchProjectActive?.().then((r) => { for (const e of r?.jobs ?? []) if (!views.has(e.chat ?? '')) noteCopyEvent(e); }, (cause) => console.warn('[project-copy] could not ask for the copies in progress', cause));
}
/** Tests only. */
export function resetProjectCopyForTests(): void { views.clear(); meta.clear(); there.clear(); ignored.clear(); installed = false; emit(); }
