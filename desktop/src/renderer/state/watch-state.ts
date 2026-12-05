// watch-state.ts — what a window knows about a chat it SHOWS but another device RUNS (mesh watching, design 5.5). DATA ONLY: nothing here draws anything.
//
// The main process pushes one `session:watch-state` event whenever the chat's connection changes (mesh-remote-chats.ts); this keeps the latest per chat and lets any screen
// follow it with `useWatchState(sessionId)`. A chat that is not watched has no entry (it is a local chat), so existing screens that never call this are unaffected.
//
// WHAT EACH LATER SCREEN READS (the screens themselves come from approved designs):
//   host chip "On <device>"          state.hostDevice (hex id; the device list names it)
//   "Not sent" notice + Continue here the typed-text result: window.claude.session.claudeControl(...) answers { status, notSent: { reason, keepText } } (shared/claude-control-types.ts)
//   offline / update notices          state.state: 'host-offline' | 'update-needed' | 'not-hosted' | 'gone' | 'connecting'
//   "this device cannot type here"    state.state !== 'live' (no host switch exists: any member watching a chat may type)  -> chatCapabilities(...).typeHere
//   per-chat limits sentence          chatCapabilities(...) + WATCHER_LIMITS / limitSentence (shared/watch-limits.ts)
import { useSyncExternalStore } from 'react';
import type { Capabilities } from '../../shared/capabilities';
import { capabilitiesForChat, type ChatCapabilities } from '../../shared/watch-limits';

export interface WatchState {
  sessionId: string;
  hostDevice: string;
  version: string;
  /** 'connecting' | 'live' | 'host-offline' | 'update-needed' | 'not-hosted' | 'gone' | 'closed' (mesh/watch/proxy.ts ProxyState) */
  state: string;
}

const by = new Map<string, WatchState>();
const subs = new Set<() => void>();
let attached = false;
const emit = (): void => { for (const cb of [...subs]) cb(); };

/** Apply one pushed state (exported so a test can drive it without a bridge). A closed chat is forgotten. */
export function applyWatchState(e: WatchState): void {
  const had = by.get(e.sessionId);
  if (e.state === 'closed') { if (by.delete(e.sessionId)) emit(); return; }
  if (had && had.state === e.state && had.hostDevice === e.hostDevice && had.version === e.version) return;
  by.set(e.sessionId, e);
  emit();
}

/** Listen to the bridge once, on the first subscriber (a window with no watched chat never subscribes, so costs nothing). */
function attach(): void {
  if (attached) return;
  attached = true;
  (window as { claude?: { session?: { onWatchState?: (cb: (e: WatchState) => void) => unknown } } }).claude?.session?.onWatchState?.(applyWatchState);
}

export function getWatchState(sessionId: string): WatchState | undefined { return by.get(sessionId); }
const subscribe = (cb: () => void): (() => void) => { attach(); subs.add(cb); return () => { subs.delete(cb); }; };

/** The watching state of one chat, or undefined for a chat this device runs itself. */
// WHY not exported yet: no screen reads it until the watching UI is built (the owner approves that on a deck); the ratchet counts an unused export, so the screen's change exports it.
function useWatchState(sessionId: string | null | undefined): WatchState | undefined {
  return useSyncExternalStore(subscribe, () => (sessionId ? by.get(sessionId) : undefined));
}

/**
 * THE one function a screen calls to learn what a chat can do on this device (design 2.1 limits). A local chat (no watch state) is exactly `windowCaps` plus the window's own
 * flags; a watched chat has the watcher limits switched off, and `typeHere` is true only while the host is live (an app too old for the host's live protocol is its own state, 'update-needed').
 */
export function chatCapabilities(sessionId: string, windowCaps: Capabilities, own: { office: boolean; imagePaste: boolean; fileDrop: boolean }): ChatCapabilities {
  const w = by.get(sessionId);
  return capabilitiesForChat(windowCaps, own, w ? { hostedHere: false, typeHere: w.state === 'live' } : { hostedHere: true });
}

/** For tests: forget everything. */
export function resetWatchStates(): void { by.clear(); emit(); }
