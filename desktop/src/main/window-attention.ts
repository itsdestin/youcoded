// Which chats need the person: every window reports its chats' attention state; the merged summary goes back to all
// windows (and pops a docked buddy out).
import { BrowserWindow, webContents } from 'electron';
import { IPC, type AttentionState, type AttentionSummary, type SessionStatusDotColor } from '../shared/types';

export interface AttentionReport {
  attentionState: AttentionState;
  awaitingApproval: boolean;
  /** The dot colour the reporting window worked out, forwarded so the buddy's dot matches the switcher's. */
  status?: SessionStatusDotColor;
}

export interface AttentionBuddy {
  setAttentionNeeded(needed: boolean): void;
  watchedSession(): string | null | undefined;
}

export function createWindowAttention(getBuddy: () => AttentionBuddy | null) {
  const reports = new Map<number, Map<string, AttentionReport>>(); // window id -> session id -> state

  // Also pulled by a window on mount: the push is on change only, so a new window would otherwise read a chat that is
  // already mid-turn as grey until its state next flipped.
  const summary = (): AttentionSummary => {
    const perSession: Record<string, AttentionReport> = {};
    let anyNeedsAttention = false;
    for (const byWin of reports.values()) {
      for (const [sid, state] of byWin) {
        perSession[sid] = state;
        // An error's light is amber until seen; any other colour means the person has seen it.
        if (state.attentionState === 'error' && state.status && state.status !== 'red' && state.status !== 'amber' && !state.awaitingApproval) continue;
        // 'ok' and 'session-died' are passive. Red also covers what the chat itself does not count: a Browser card, a notice in the terminal.
        if (state.status === 'red' || state.awaitingApproval || (state.attentionState !== 'ok' && state.attentionState !== 'session-died')) anyNeedsAttention = true;
      }
    }
    return { anyNeedsAttention, perSession };
  };

  /** The buddy chat is open on a session: tell its owning window, so a failure's red dot clears there. */
  const tellOwnerSeenInBuddy = (): void => {
    const sid = getBuddy()?.watchedSession();
    if (!sid) return;
    for (const [wcId, byWin] of reports) {
      if (!byWin.has(sid)) continue;
      const wc = webContents.fromId(wcId);
      if (wc && !wc.isDestroyed()) wc.send(IPC.SESSION_SEEN_IN_BUDDY, sid);
    }
  };

  let timer: NodeJS.Timeout | null = null;
  // Debounced: several chats changing at once must not flood the buddy.
  const changed = (): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      const now = summary();
      for (const win of BrowserWindow.getAllWindows()) {
        if (!win.isDestroyed()) win.webContents.send(IPC.SESSION_ATTENTION_SUMMARY, now);
      }
      getBuddy()?.setAttentionNeeded(now.anyNeedsAttention);
      tellOwnerSeenInBuddy();
    }, 100);
  };

  return {
    summary,
    tellOwnerSeenInBuddy,
    report(windowId: number, payload: { sessionId: string } & ({ clear: true } | AttentionReport)): void {
      let byWin = reports.get(windowId);
      if (!byWin) { byWin = new Map(); reports.set(windowId, byWin); }
      if ('clear' in payload) byWin.delete(payload.sessionId);
      else byWin.set(payload.sessionId, { attentionState: payload.attentionState, awaitingApproval: payload.awaitingApproval, status: payload.status });
      changed();
    },
    /** A closed or reloaded window's reports must not linger in the summary. */
    forgetWindow(windowId: number): void {
      reports.delete(windowId);
      changed();
    },
    /** A session that ended without its window saying so must not keep asking for attention. */
    forgetSession(sessionId: string): void {
      let removed = false;
      for (const byWin of reports.values()) if (byWin.delete(sessionId)) removed = true;
      if (removed) changed();
    },
  };
}
