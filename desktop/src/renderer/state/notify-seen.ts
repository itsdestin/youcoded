// Two tiny per-screen stores for the in-chat notification card (NotifyCard):
//
//   - NEW: which notifications glow here. The computer says which one nobody has
//     seen (`newNotify` in session:summary, the same answer as the light in the
//     list), so seen on any screen is seen on all (Destin, 2026-12-21, deck D-3
//     `device`: "it should work like the lights in the list"). The one difference:
//     the screen you are looking at keeps the outline until you rest on, tap or
//     answer it, or opening the chat would remove it before you found it.
//   - SEEN: which ones were clicked here, remembered in localStorage so a reload
//     does not relight a question that still waits for its answer.
//   - ON SCREEN: which cards are currently visible in their chat. ChatView reads
//     it to decide whether "Jump to notification" is needed.
//
// Plain subscribe/notify stores read with useSyncExternalStore, so only the one
// card or button whose answer changed redraws (performance.md rule 3).
import { useSyncExternalStore } from 'react';

const STORAGE_KEY = 'youcoded-notify-seen';
/** Enough for months of notifications; the oldest are dropped first. */
const SEEN_MAX = 300;

function loadSeen(): string[] {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

let seenOrder: string[] | null = null;
let seen: Set<string> | null = null;
const seenListeners = new Set<() => void>();

function seenSet(): Set<string> {
  if (!seen) { seenOrder = loadSeen(); seen = new Set(seenOrder); }
  return seen;
}

const glowing = new Set<string>();
/** Each session's `newNotify` in the last summary: only its going away is news. */
let said = new Map<string, string>();
/** The chats drawn in front on this screen (ChatView). */
const shown = new Set<string>();
let inputAt = -Infinity;
/** As long as the computer counts somebody as reading (main/reply-attention.ts IDLE_AFTER_MS). */
const READING_MS = 180_000;

/** The person used this screen (usePresenceReport). */
export function noteInputHere(): void { inputAt = Date.now(); }
export function setChatShown(sessionId: string, on: boolean): void { if (on) shown.add(sessionId); else shown.delete(sessionId); }

/** Was it THIS screen that the computer just heard was reading the chat? */
const readHere = (sessionId: string) => shown.has(sessionId) && document.visibilityState === 'visible' && Date.now() - inputAt < READING_MS;

/** Every summary the computer sends goes through here (useSessionSummaries). */
export function takeNewNotifies(summaries: Record<string, { newNotify?: string }>): void {
  let changed = false;
  const next = new Map<string, string>();
  for (const [sessionId, s] of Object.entries(summaries)) {
    if (!s.newNotify) continue;
    next.set(sessionId, s.newNotify);
    if (said.get(sessionId) !== s.newNotify && !glowing.has(s.newNotify)) { glowing.add(s.newNotify); changed = true; }
  }
  for (const [sessionId, id] of said) {
    if (next.get(sessionId) !== id && !readHere(sessionId) && glowing.delete(id)) changed = true;
  }
  said = next;
  if (changed) for (const l of seenListeners) l();
}

export function markNotifySeen(toolUseId: string): void {
  const set = seenSet();
  if (set.has(toolUseId)) return;
  set.add(toolUseId);
  seenOrder!.push(toolUseId);
  while (seenOrder!.length > SEEN_MAX) set.delete(seenOrder!.shift()!);
  try { window.localStorage.setItem(STORAGE_KEY, JSON.stringify(seenOrder)); } catch { /* benign: storage full or blocked: clicks just aren't remembered */ }
  for (const l of seenListeners) l();
}

function subscribeSeen(cb: () => void): () => void {
  seenListeners.add(cb);
  return () => { seenListeners.delete(cb); };
}

export function useNotifySeen(toolUseId: string | null | undefined): boolean {
  return useSyncExternalStore(subscribeSeen, () => (toolUseId ? seenSet().has(toolUseId) || !glowing.has(toolUseId) : true));
}

const onScreen = new Set<string>();
const screenListeners = new Set<() => void>();

export function setNotifyOnScreen(toolUseId: string, visible: boolean): void {
  if (visible === onScreen.has(toolUseId)) return;
  if (visible) onScreen.add(toolUseId); else onScreen.delete(toolUseId);
  for (const l of screenListeners) l();
}

function subscribeScreen(cb: () => void): () => void {
  screenListeners.add(cb);
  return () => { screenListeners.delete(cb); };
}

export function useNotifyOnScreen(toolUseId: string | null | undefined): boolean {
  return useSyncExternalStore(subscribeScreen, () => (toolUseId ? onScreen.has(toolUseId) : false));
}

// LATEST: each session's latest "Notify user" call since the person last spoke
// (the reducer's `latestNotify`, published by ChatView). Only that one can be
// "new": once the person sends a message it stops being latest, so its glow
// goes without a click (Destin, 2026-10-26: "disappear when i send a message").
const latest = new Map<string, string>();
const latestListeners = new Set<() => void>();

export function setLatestNotify(sessionId: string, toolUseId: string | null): void {
  if ((latest.get(sessionId) ?? null) === toolUseId) return;
  if (toolUseId) latest.set(sessionId, toolUseId); else latest.delete(sessionId);
  for (const l of latestListeners) l();
}

function subscribeLatest(cb: () => void): () => void {
  latestListeners.add(cb);
  return () => { latestListeners.delete(cb); };
}

/** True while one of `toolUseIds` is its session's latest notification and has not been seen. */
export function useNotifyActive(sessionId: string, toolUseIds: readonly string[]): boolean {
  const current = useSyncExternalStore(subscribeLatest, () => latest.get(sessionId) ?? null);
  const mine = current && toolUseIds.includes(current) ? current : null;
  return !useNotifySeen(mine);
}

/** Tests only: forget everything this module holds in memory. */
export function resetNotifyStoresForTest(): void {
  seen = null; seenOrder = null; onScreen.clear(); latest.clear(); glowing.clear(); said = new Map(); shown.clear(); inputAt = -Infinity;
}
