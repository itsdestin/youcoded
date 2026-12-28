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
import { useEffect, useState, useSyncExternalStore } from 'react';
import type { Capabilities } from '../../shared/capabilities';
import { noteNotSent } from './watch-not-sent';
import { capabilitiesForChat, type ChatCapabilities } from '../../shared/watch-limits';

export interface WatchState {
  sessionId: string;
  hostDevice: string;
  version: string;
  chatId?: string;
  /** 'connecting' | 'live' | 'host-offline' | 'update-needed' | 'not-hosted' | 'gone' | 'closed' (mesh/watch/proxy.ts ProxyState) */
  state: string;
  /** Destin, watching deck W-13, 2026-12-07: full parity. ONE-OFF, never stored: send ids the host confirmed AFTER this device gave up waiting (read with `onLateDelivered`). */
  lateDelivered?: string[];
  /** ONE-OFF, never stored: sends typed before a re-point that were never confirmed; shown in doubt (the "did not confirm" strip), never resent. */
  inDoubt?: string[];
  /** ONE-OFF, never stored: a stop / retry / continue / end-command the host did not take (read with `onWatchRefused`). `reason` is the host's or the link's own word. */
  refused?: { what: string; reason: string };
  /** Destin, watching deck W-13: full parity. The chat's own numbers as the device RUNNING it reads them; absent until the first set arrives and while that device is unreachable. */
  status?: WatchStatus;
  /** Why the running device could not start the chat (with state 'gone'). */
  didNotStart?: string;
  /** True for a chat this device cannot run (an Antigravity chat on a phone): no "Continue here". */
  stays?: true;
}
/** What the status bar draws for a chat, from the device running it (same fields the bar reads for a local chat). */
interface WatchStatus { /** The mode the running device holds for the chat (its own record); the watcher's footer shows this one. */ permissionMode?: string; contextPercent: number | null; gitBranch: string | null; sessionStats: unknown; usage: unknown; chatgptUsage: unknown }

type LateListener = (sessionId: string, sendIds: string[]) => void;
type RefusedListener = (sessionId: string, refused: { what: string; reason: string }) => void;
const lateSubs = new Set<LateListener>();
const refusedSubs = new Set<RefusedListener>();

const by = new Map<string, WatchState>();
const subs = new Set<() => void>();
let attached = false;
const emit = (): void => { for (const cb of [...subs]) cb(); };

// Watched chats whose running device cannot vouch for anything in flight: it is off, or has not filled this view again since it was.
const quiet = new Set<string>();
const quietSubs = new Set<(sessionId: string) => void>();
function setQuiet(sessionId: string, is: boolean): void {
  if (quiet.has(sessionId) === is) return;
  if (is) quiet.add(sessionId); else quiet.delete(sessionId);
  for (const cb of [...quietSubs]) cb(sessionId);
}
/** True from "offline" until that device fills the view again: nothing may look as if it is still going. */
export function isWatchQuiet(sessionId: string): boolean { return quiet.has(sessionId); }
export function onWatchQuiet(cb: (sessionId: string) => void): () => void { quietSubs.add(cb); return () => { quietSubs.delete(cb); }; }
export function useWatchQuiet(sessionId: string): boolean {
  return useSyncExternalStore(subscribe, () => quiet.has(sessionId));
}

/** Apply one pushed state (exported so a test can drive it without a bridge). A closed chat is forgotten. */
export function applyWatchState(incoming: WatchState): void {
  // the one-off fields are told to their listeners and never stored: a stored copy would be told again on every later state change
  const { lateDelivered, refused, inDoubt, ...e } = incoming;
  // WHY: a send in doubt must stay visibly in doubt on the re-opened chat (same strip a timed-out send gets), never silently vanish
  if (inDoubt?.length) noteNotSent(e.sessionId, 'no-answer');
  if (lateDelivered?.length) for (const cb of [...lateSubs]) cb(e.sessionId, lateDelivered);
  if (refused) for (const cb of [...refusedSubs]) cb(e.sessionId, refused);
  const had = by.get(e.sessionId);
  // (kept through 'connecting': asking again is not an answer)
  if (e.state === 'live' || e.state === 'closed') setQuiet(e.sessionId, false); else if (e.state === 'host-offline' || e.state === 'gone' || e.state === 'not-hosted') setQuiet(e.sessionId, true);
  if (e.state === 'closed') { if (by.delete(e.sessionId)) emit(); return; }
  if (had && had.state === e.state && had.hostDevice === e.hostDevice && had.version === e.version && had.chatId === e.chatId && had.didNotStart === e.didNotStart && JSON.stringify(had.status) === JSON.stringify(e.status)) return;
  by.set(e.sessionId, e);
  emit();
}

/** Listen to the bridge once, on the first subscriber (a window with no watched chat never subscribes, so costs nothing). */
function attach(): void {
  if (attached) return;
  // WHY only once there is a bridge: the phone app installs it after modules load, and some subscribe while loading. Counting that as attached left the phone deaf to watched chats ("This phone" on a laptop's chat).
  const session = (window as { claude?: { session?: { onWatchState?: (cb: (e: WatchState) => void) => unknown } } }).claude?.session;
  if (!session?.onWatchState) return;
  attached = true;
  session.onWatchState(applyWatchState);
}

/** Told when the host confirmed a send this device had stopped waiting for (so text put back in the box for it is already delivered). Returns its unsubscribe. */
export function onLateDelivered(cb: LateListener): () => void { attach(); lateSubs.add(cb); return () => { lateSubs.delete(cb); }; }
/** Told when a stop / retry / continue / end-command did not reach the host. Returns its unsubscribe. */
export function onWatchRefused(cb: RefusedListener): () => void { attach(); refusedSubs.add(cb); return () => { refusedSubs.delete(cb); }; }

/** The mode the footer shows for a chat: while another device runs it, THAT device's own mode (when it has said), else this window's record. `valid` = the modes the footer knows. */
export function modeToShow<M extends string>(watched: string | undefined, own: M | 'unknown', valid: readonly M[]): M | 'unknown' {
  return watched && (valid as readonly string[]).includes(watched) ? (watched as M) : own;
}
export function getWatchState(sessionId: string): WatchState | undefined { return by.get(sessionId); }
/**
 * Is this chat one that another device RUNS (this window only shows it)? THE one question every screen that reads this device's files, folders, git, terminal or browser asks before it does:
 * for such a chat every path and id belongs to the other device, so a read here would at best find nothing and at worst show a DIFFERENT local file that happens to share the path.
 */
export function isWatchedChat(sessionId: string | null | undefined): boolean { return !!sessionId && by.has(sessionId); }
/** The same question for a component: redraws when the chat becomes watched or stops being so. */
export function useIsWatchedChat(sessionId: string | null | undefined): boolean {
  return useSyncExternalStore(subscribe, () => isWatchedChat(sessionId));
}
const subscribe = (cb: () => void): (() => void) => { attach(); subs.add(cb); return () => { subs.delete(cb); }; };

/** The watching state of one chat, or undefined for a chat this device runs itself. */
// WHY exported now: the watching screens (chip, strip, status numbers; watching deck W-1..W-9) read it.
export function useWatchState(sessionId: string | null | undefined): WatchState | undefined {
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
export function resetWatchStates(): void { by.clear(); for (const id of [...quiet]) setQuiet(id, false); emit(); }

/** The name of the device running a watched chat ('another device' until the Mesh says); null for a chat this device runs itself. */
export function useWatchedDeviceName(sessionId: string | null | undefined): string | null {
  const watched = useIsWatchedChat(sessionId);
  const host = sessionId ? by.get(sessionId)?.hostDevice : undefined;
  const [name, setName] = useState<string | null>(null);
  useEffect(() => {
    if (!watched || !host) { setName(null); return undefined; }
    let live = true;
    const mesh = (window as { claude?: { mesh?: { state?: () => Promise<{ devices?: Array<{ id: string; name: string }> } | null> } } }).claude?.mesh;
    void mesh?.state?.().then((s) => { if (live) setName(s?.devices?.find((d) => d.id === host)?.name ?? null); }, () => { if (live) setName(null); });
    return () => { live = false; };
  }, [watched, host]);
  return watched ? name || 'another device' : null;
}
/**
 * The one line a screen shows in place of something that reads THIS device's files, git, terminal or browser, for a chat another device runs. `null` for a chat this device runs itself (draw the screen as always).
 * WHY a sentence and not a feature: the owner's rule is "a loud, named 'not here yet' is fine, a quiet wrong answer is not" (design bar). The words are a draft until the watching notices deck settles them.
 */
export function useWatchedNotice(sessionId: string | null | undefined): string | null {
  const name = useWatchedDeviceName(sessionId);
  return name === null ? null : watchedNoticeText(name);
}
/** The sentence itself (exported so a test and the non-React callers say the same words). */
export const watchedNoticeText = (deviceName?: string | null): string => `This lives on ${deviceName || 'another device'}.`;
