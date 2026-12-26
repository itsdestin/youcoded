// Each conversation's browser state as pushed by main, and which have the panel open. An external
// store with selectors, not Context: a busy browser pushes several times a second.
import { useEffect, useSyncExternalStore } from 'react';
import type { BrowserSessionState } from '../../shared/browser-types';
import { getCapabilities, isRemoteMode } from '../platform';
import { REMOTE_RECONNECTED_EVENT } from '../remote-events';

type Listener = () => void;

const states = new Map<string, BrowserSessionState>();
const paneOpen = new Set<string>();
/** Conversations whose Browser panel fills the chat area (the Expand button). */
const expanded = new Set<string>();
/** Conversations whose browser did something while their panel was closed (header dot). */
const attention = new Set<string>();
const listeners = new Set<Listener>();
let started = false;

function emit(): void { for (const l of listeners) l(); }

function bridge(): any {
  return (globalThis as any).window?.claude?.browser ?? null;
}

/** Whether this screen shows the Browser at all. */
export function browserSupported(): boolean {
  return getCapabilities().assistantBrowser && !!bridge();
}

/** Safe to call from every reader. */
export function ensureBrowserStore(): void {
  if (started || !browserSupported()) return;
  started = true;
  bridge().onState((s: BrowserSessionState) => setBrowserState(s));
  // A phone is told only about the chats it asked about, on that connection: ask again on a new one.
  if (isRemoteMode()) window.addEventListener(REMOTE_RECONNECTED_EVENT, () => { for (const id of primed) askState(id, true); });
  // Drop an ended conversation's state.
  (globalThis as any).window?.claude?.on?.sessionDestroyed?.((id: string) => forgetBrowserSession(id));
}

export function setBrowserState(s: BrowserSessionState): void {
  const prev = states.get(s.sessionId);
  states.set(s.sessionId, s);
  // A closed panel gets a dot when the assistant asks or works there.
  if (!paneOpen.has(s.sessionId) && (s.prompt || (s.busy && !prev?.busy))) attention.add(s.sessionId);
  if (!s.prompt && !s.busy && s.tabs.length === 0) attention.delete(s.sessionId);
  emit();
}

export function getBrowserState(sessionId: string | null | undefined): BrowserSessionState | null {
  return sessionId ? states.get(sessionId) ?? null : null;
}

export function isBrowserPaneOpen(sessionId: string | null | undefined): boolean {
  return !!sessionId && paneOpen.has(sessionId);
}

export function openBrowserPane(sessionId: string): void {
  if (paneOpen.has(sessionId) && !attention.has(sessionId)) return;
  paneOpen.add(sessionId);
  attention.delete(sessionId);
  emit();
}

export function closeBrowserPane(sessionId: string): void {
  if (!paneOpen.delete(sessionId)) return;
  expanded.delete(sessionId); // reopening starts at the side again
  emit();
}

/** The panel takes the whole chat area. */
export function toggleBrowserExpanded(sessionId: string): void {
  if (!expanded.delete(sessionId)) expanded.add(sessionId);
  emit();
}

export function isBrowserExpanded(sessionId: string): boolean { return paneOpen.has(sessionId) && expanded.has(sessionId); }

export function useBrowserExpanded(sessionId: string | null | undefined): boolean {
  return useSyncExternalStore(subscribe, () => !!sessionId && isBrowserExpanded(sessionId), () => false);
}

/** Only which prompt waits, so a chat redraws when it changes and not for every page event. */
export function useBrowserPromptId(sessionId: string): string | null {
  return useSyncExternalStore(subscribe, () => states.get(sessionId)?.prompt?.id ?? null, () => null);
}

export function toggleBrowserPane(sessionId: string): void {
  if (paneOpen.has(sessionId)) closeBrowserPane(sessionId); else openBrowserPane(sessionId);
}

/** Forget a conversation that ended. */
export function forgetBrowserSession(sessionId: string): void {
  primed.delete(sessionId);
  const had = states.delete(sessionId) || paneOpen.delete(sessionId) || attention.delete(sessionId);
  paneOpen.delete(sessionId); attention.delete(sessionId); expanded.delete(sessionId);
  if (had) emit();
}

function subscribe(l: Listener): () => void {
  ensureBrowserStore();
  listeners.add(l);
  return () => { listeners.delete(l); };
}

/** One conversation's state (null until the browser has said anything about it). */
export function useBrowserState(sessionId: string | null | undefined): BrowserSessionState | null {
  return useSyncExternalStore(subscribe, () => getBrowserState(sessionId), () => null);
}

export function useBrowserPaneOpen(sessionId: string | null | undefined): boolean {
  return useSyncExternalStore(subscribe, () => isBrowserPaneOpen(sessionId), () => false);
}

/** Showing pages in the background: App opens the panel the first time it turns true. A boolean,
 *  so App redraws only on a flip. */
export function useBrowserWantsPane(sessionId: string | null | undefined): boolean {
  return useSyncExternalStore(subscribe, () => {
    const s = getBrowserState(sessionId);
    return !!s && s.run === 'running' && s.tabs.length > 0 && !s.windowShown;
  }, () => false);
}

const primed = new Set<string>();

/** Ask once for current state: a reloaded or later window only learns from pushes. */
function primeBrowserState(sessionId: string | null | undefined): void {
  if (!sessionId || primed.has(sessionId) || (states.has(sessionId) && !isRemoteMode()) || !browserSupported()) return;
  primed.add(sessionId);
  ensureBrowserStore();
  askState(sessionId, false);
}

function askState(sessionId: string, replace: boolean): void {
  void bridge().state(sessionId).then((s: BrowserSessionState | null) => {
    if (s && (replace || !states.has(sessionId))) setBrowserState(s);
  }).catch(() => { primed.delete(sessionId); });
}

/** Shown on every chat of a screen that has the Browser. */
export function useBrowserButton(sessionId: string | null | undefined): { show: boolean; open: boolean; dot: boolean } {
  // Prime here: header and menu are mounted for the active chat.
  useEffect(() => { primeBrowserState(sessionId); }, [sessionId]);
  const show = !!sessionId && browserSupported();
  const open = useBrowserPaneOpen(sessionId);
  const dot = useSyncExternalStore(subscribe, () => !!sessionId && attention.has(sessionId), () => false);
  return { show, open, dot };
}

/** Tests only. */
export function resetBrowserStoreForTests(): void {
  states.clear(); paneOpen.clear(); attention.clear(); expanded.clear(); listeners.clear(); primed.clear(); started = false;
}
