// A window's close, in order: list unsaved files (unsaved-quit.ts), ask about its chat sessions, close. The
// answer is carried out only when a close really goes through, so a veto drops it. A second X on an unresponsive
// window offers "close anyway" natively; its sessions keep running.

export interface CloseEvent { preventDefault(): void }

/** How long after an X a second X counts as "still waiting on it". */
export const HUNG_CLOSE_WINDOW_MS = 10_000;

export interface CloseGateDeps<Answer> {
  /** Buddy windows never own sessions: they close freely. */
  buddy: boolean;
  /** Whole-app quit already saved and settled everything; the window just goes. */
  shuttingDown(): boolean;
  /** True: it has unsaved edits and was just shown their list. */
  refuseForUnsaved?(): boolean;
  /** Office editors journal their newest edits first; null with none. Capped by the caller. */
  syncJournals?(): Promise<void> | null;
  /** The chat sessions this window owns right now. */
  sessionIds(): string[];
  /** Ask the person (resolves with their answer; concurrent asks share one prompt). */
  ask(count: number): Promise<Answer>;
  /** Carry out the answer for these sessions (called once the window has actually closed). */
  apply(answer: Answer, sessionIds: string[]): boolean;
  /** Whether the answer lets the window close (Cancel does not). Default: `answer.close`. */
  closes?(answer: Answer): boolean;
  isDestroyed(): boolean;
  close(): void;
  /** The window stopped responding (Electron 'unresponsive', not yet 'responsive'). */
  unresponsive(): boolean;
  /** The native "not responding — close anyway?" question; true = Close anyway. */
  confirmCloseHung(): Promise<boolean>;
  /** Close without the page's unload (win.destroy()). */
  destroy(): void;
  now?(): number;
}

type Remembered<Answer> = { answer: Answer; sessionIds: string[] };

export function createCloseGate<Answer>(d: CloseGateDeps<Answer>) {
  const now = d.now ?? Date.now;
  const closes = d.closes ?? ((a: Answer) => (a as { close?: boolean }).close === true);
  let confirmed: Remembered<Answer> | null = null; // answered, waiting for the close that goes through
  let lastCloseAt: number | null = null;
  let askingHung = false;
  let asking = false; // the sessions prompt is up: a second press waits on it, never asks again
  let journalsSynced = false; // the close this gate re-issued after its editors journaled
  // Carried out in onClosed: the page can still veto during `close`, and its chats must not end then.
  let goingThrough: Remembered<Answer> | null = null;
  return {
    async onClose(ev: CloseEvent): Promise<void> {
      if (d.buddy) return;
      if (d.shuttingDown()) return;
      // A hung window: the previous X is stuck behind a page that cannot answer.
      const t = now();
      if (lastCloseAt !== null && t - lastCloseAt <= HUNG_CLOSE_WINDOW_MS && d.unresponsive()) {
        ev.preventDefault();
        if (askingHung) return;
        askingHung = true;
        try {
          if (await d.confirmCloseHung()) { if (!d.isDestroyed()) d.destroy(); }
        } finally {
          askingHung = false;
        }
        return;
      }
      lastCloseAt = t;
      // Unsaved edits come first, in every window.
      if (d.refuseForUnsaved?.()) {
        ev.preventDefault();
        // A sessions answer must not be carried out by a later, different close.
        confirmed = null;
        return;
      }
      // On every close that would go through: after a cancelled one, typing goes on.
      if (!journalsSynced) {
        const sync = d.syncJournals?.();
        if (sync) {
          ev.preventDefault();
          await sync;
          journalsSynced = true;
          if (!d.isDestroyed()) d.close();
          return;
        }
      }
      journalsSynced = false;
      const r = confirmed;
      confirmed = null;
      if (r) {
        // Sessions owned at confirm time AND still here (one dragged away meanwhile is not ended).
        const owned = d.sessionIds();
        goingThrough = { answer: r.answer, sessionIds: r.sessionIds.filter((id) => owned.includes(id)) };
        return;
      }
      const ids = d.sessionIds();
      if (ids.length === 0) return; // no sessions — close freely
      ev.preventDefault();
      // A second press while the prompt is up does nothing.
      if (asking) return;
      asking = true;
      let answer: Answer;
      try { answer = await d.ask(ids.length); } finally { asking = false; }
      if (!closes(answer)) return; // Cancel — the window stays, and the next press asks again
      confirmed = { answer, sessionIds: d.sessionIds() };
      if (!d.isDestroyed()) d.close();
    },
    /** The page vetoed its unload (Electron `will-prevent-unload`): the close did not happen. */
    onUnloadPrevented(): void {
      confirmed = null;
      goingThrough = null; // the window stays: its chats must stay running
    },
    /** The window has really closed (Electron `closed`): only now are the confirmed chats ended. */
    onClosed(): void {
      const r = goingThrough;
      goingThrough = null;
      if (r) d.apply(r.answer, r.sessionIds);
    },
  };
}
