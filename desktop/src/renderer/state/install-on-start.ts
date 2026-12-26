// install-on-start.ts — the "New session" tab that waits for Claude Code to install (Install on Start redesign, 2026-12-09).
//
// WHAT IT IS: when a chat is already open and the person presses Start for a Claude Code session on a computer that does not have
// Claude Code yet, a tab named "New session" appears at once. It looks like an ordinary empty chat, with a download band above the
// message box. This file owns that tab's whole life, with no React in it so it can be tested alone:
//   begin  -> tab appears (installing) and the install runs
//   ok     -> the caller starts the real session; the tab is then handed over (finish) and disappears from here
//   failed -> the tab stays, now showing why, with Try again / Close tab
//   close  -> the tab is gone; the install may still finish in the background, but NO session is started for it (and one already
//             being created is torn down)
// The tab is renderer-only (like state/pending-handoff.ts): the computer never hears of it until the real session exists.
import { useSyncExternalStore } from 'react';
import { newId } from '../utils/new-id';

/** Prefix shared with the handoff tab on purpose: every place that already leaves "pending" tabs alone (no first-page load, no
 *  terminal, no phone watch, kept through session-list syncs) then leaves this one alone too. */
const INSTALL_TAB_PREFIX = 'pending-handoff:install-';
export const isInstallTabId = (id: unknown): boolean => String(id ?? '').startsWith(INSTALL_TAB_PREFIX);

type InstallTabKind = 'install' | 'start';
export interface InstallTab {
  tabId: string;
  name: string;
  phase: 'installing' | 'failed';
  /** The installer's own sentence ('' when it gave none; nothing is guessed). */
  error: string;
  /** Which step failed: the install, or the session start after a good install. Words the failure's title. */
  failedStep: InstallTabKind;
  cwd: string;
}

export interface InstallOnStartDeps<Args, Created = unknown> {
  install: () => Promise<{ success: boolean; error?: string } | undefined>;
  /** Install worked and the tab is still open: ask the computer for the real session. Throwing marks the tab failed (step 'start'). */
  createSession: (args: Args) => Promise<Created>;
  /** The session exists and the tab is still open: rebind the tab to it (the unsent draft goes with it). */
  admit: (tabId: string, created: Created, args: Args) => void;
  /** WHY (review fix): the tab was closed while the computer was still creating the session. That session was never wanted, so it is
   *  torn down instead of appearing as a tab the person had just closed. */
  discard: (created: Created) => void;
  /** The tab appeared / went (the caller adds or removes the tab in its session list). */
  onOpen: (tab: InstallTab) => void;
  onClose: (tabId: string) => void;
  newId?: () => string;
}

export function createInstallOnStart<Args extends { cwd: string }, Created = unknown>(deps: InstallOnStartDeps<Args, Created>) {
  let tab: InstallTab | null = null;
  let args: Args | null = null;
  // WHY a run counter: closing the tab (or a retry) must make the older install's late answer do nothing.
  let run = 0;
  let running = false;
  const listeners = new Set<() => void>();
  const emit = () => { for (const l of listeners) l(); };
  const set = (next: InstallTab | null) => { tab = next; emit(); };

  async function go(myRun: number, myTab: InstallTab, myArgs: Args): Promise<void> {
    running = true;
    let error: string | null = null;
    try {
      const r = await deps.install();
      if (!r || r.success === false) error = r?.error ?? '';
    } catch (e) { error = e instanceof Error ? e.message : ''; }
    running = false;
    // Closed (or retried) while installing: the person left; start nothing.
    if (myRun !== run || !tab || tab.tabId !== myTab.tabId) return;
    if (error !== null) { set({ ...tab, phase: 'failed', error, failedStep: 'install' }); return; }
    try {
      const created = await deps.createSession(myArgs);
      // Closed (or retried) while the session was being created: undo it, admit nothing.
      if (myRun !== run || !tab || tab.tabId !== myTab.tabId) { deps.discard(created); return; }
      deps.admit(myTab.tabId, created, myArgs);
      set(null); // handed over to the real session
    } catch (e) {
      if (myRun === run && tab?.tabId === myTab.tabId) set({ ...tab, phase: 'failed', error: e instanceof Error ? e.message : '', failedStep: 'start' });
    }
  }

  return {
    get tab() { return tab; },
    /** True while an install this controller started is running (also after its tab was closed: the installer is still going). */
    get installing() { return running; },
    subscribe(l: () => void) { listeners.add(l); return () => { listeners.delete(l); }; },
    /** A press of Start. A second press while the install runs starts nothing and says which tab to focus. */
    begin(a: Args): { started: boolean; tabId: string } {
      if (tab && tab.phase === 'installing') return { started: false, tabId: tab.tabId };
      // The installer is still going from a tab that was closed: do not start a second one (the same guard as before the redesign).
      if (running) return { started: false, tabId: '' };
      // A failed tab is still open: a fresh press replaces it rather than leaving two "New session" tabs.
      if (tab) { const old = tab.tabId; run++; tab = null; deps.onClose(old); }
      const t: InstallTab = { tabId: INSTALL_TAB_PREFIX + (deps.newId ?? newId)(), name: 'New session', phase: 'installing', error: '', failedStep: 'install', cwd: a.cwd };
      args = a; run++;
      set(t); deps.onOpen(t);
      void go(run, t, a);
      return { started: true, tabId: t.tabId };
    },
    /** Try again on the failed tab: same tab, same arguments, install then start. */
    retry(tabId: string): void {
      if (!tab || tab.tabId !== tabId || tab.phase !== 'failed' || !args || running) return;
      const t: InstallTab = { ...tab, phase: 'installing', error: '' };
      run++;
      set(t);
      void go(run, t, args);
    },
    /** Close tab. Whatever the install does next, no session starts. */
    close(tabId: string): boolean {
      if (!tab || tab.tabId !== tabId) return false;
      run++; set(null); deps.onClose(tabId);
      return true;
    },
  };
}

/** React read of a controller's tab. */
export function useInstallTab(c: { subscribe: (l: () => void) => () => void; readonly tab: InstallTab | null }): InstallTab | null {
  return useSyncExternalStore(c.subscribe, () => c.tab);
}

// The composer band and the failed pane live far from App, so they read the open tab through this tiny module slot.
let current: InstallTab | null = null;
const slotListeners = new Set<() => void>();
export function publishInstallTab(t: InstallTab | null): void { current = t; for (const l of slotListeners) l(); }
export function useInstallTabFor(sessionId: string | null): InstallTab | null {
  const t = useSyncExternalStore((l) => { slotListeners.add(l); return () => { slotListeners.delete(l); }; }, () => current);
  return t && sessionId && t.tabId === sessionId ? t : null;
}
