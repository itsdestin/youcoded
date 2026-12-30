// The in-app quit warning's request/answer state machine. No BrowserWindow here (effects are
// injected) so tests can drive it.
//
// No timeout on purpose: a fallback would close the window on someone still reading.
// A menu or OS quit settles a pending prompt through settleAll().
interface CloseAnswer {
  /** false = Cancel — the window stays open, nothing else happens. */
  close: boolean;
  /** Sent by the window; nothing reads it. */
  reopen?: boolean;
}

export interface CloseRequestPush {
  requestId: string;
  sessions: number;
  /** 'update' = Restart to update asked, 'restart' = Settings' Restart now: the prompt words it so, not as a close. */
  reason?: 'update' | 'restart';
  /** The window also says that some chats may not have synced (mesh/quit-sync.ts). */
  unsynced?: boolean | 'files';
}

export interface CloseRequestManagerDeps {
  /** Mints a requestId. A real caller wants something unguessable
   *  (`randomUUID`); a test wants something deterministic. */
  genId: () => string;
}

interface PendingRequest {
  requestId: string;
  resolvers: Array<(answer: CloseAnswer) => void>;
  /** What a whole-app quit (settleAll) resolves this request as. */
  onQuit: CloseAnswer;
}

/** A whole-app-quit settle: close, but keep sessions tracked, as after a crash. */
const KEEP_TRACKED: CloseAnswer = { close: true, reopen: true };

/** A quit must settle an open restart prompt as Cancel: "close" would read as Yes. */
const CANCEL: CloseAnswer = { close: false };

/** The restart prompts' key (update or Restart now): webContents ids are positive, so it never shares a window's slot. */
export const UPDATE_REQUEST_KEY = -1;

export interface CloseRequestManager {
  /** Ask windowId's renderer to confirm. While one is outstanding, another call for the same
   *  window reuses it (`send` is not called again) and both promises resolve together. */
  request(windowId: number, sessions: number, send: (push: CloseRequestPush) => void, opts?: { reason?: 'update' | 'restart'; unsynced?: boolean | 'files' }): Promise<CloseAnswer>;
  /** The renderer answered. A no-op if the request already settled. */
  answer(requestId: string, answer: CloseAnswer): void;
  /** The window reloaded or crashed with its prompt open: settle as Cancel, or every later
   *  X press would reuse the dead request and the window could never close. */
  dropFor(windowId: number): void;
  /** A whole-app quit settles every pending prompt and calls `cancelled` so the caller can push
   *  `window:close-request-cancelled`. Call once, at the top of shutdownApp(). */
  settleAll(cancelled: (windowId: number, requestId: string) => void): void;
}

export interface CloseAnswerEffects {
  untrack: (sessionId: string) => void;
  /** End the program, not the chat: nobody is told it was closed (session-manager.ts endForWindowClose). */
  endKeepingChat: (sessionId: string) => void;
  releaseSession: (sessionId: string) => void;
}

/**
 * Applies a settled answer. `currentlyOwned` must be read AFTER `request()` resolves: the prompt
 * does not block the strip, so sessions can move or close meanwhile.
 * Returns whether to close the window (false only for Cancel).
 */
export function applyCloseAnswer(
  answer: { close: boolean; reopen?: boolean },
  currentlyOwned: readonly string[],
  effects: CloseAnswerEffects,
): boolean {
  if (!answer.close) return false;
  // Closing a window or quitting is not closing a chat: they stay listed and open again at the next launch.
  for (const sid of currentlyOwned) {
    effects.endKeepingChat(sid);
    effects.releaseSession(sid);
  }
  return true;
}

export function createCloseRequestManager(deps: CloseRequestManagerDeps): CloseRequestManager {
  const pending = new Map<number, PendingRequest>();

  function settle(windowId: number, answer: CloseAnswer): void {
    const entry = pending.get(windowId);
    if (!entry) return; // already settled
    pending.delete(windowId);
    for (const resolve of entry.resolvers) resolve(answer);
  }

  return {
    request(windowId, sessions, send, opts) {
      const existing = pending.get(windowId);
      if (existing) {
        return new Promise((resolve) => existing.resolvers.push(resolve));
      }
      const requestId = deps.genId();
      const entry: PendingRequest = { requestId, resolvers: [], onQuit: opts?.reason ? CANCEL : KEEP_TRACKED };
      pending.set(windowId, entry);
      const promise = new Promise<CloseAnswer>((resolve) => entry.resolvers.push(resolve));
      send({ requestId, sessions, ...(opts?.reason ? { reason: opts.reason } : {}), ...(opts?.unsynced ? { unsynced: opts.unsynced } : {}) });
      return promise;
    },

    answer(requestId, answer) {
      for (const [windowId, entry] of pending) {
        if (entry.requestId === requestId) { settle(windowId, answer); return; }
      }
      // No pending entry: already settled. Ignored on purpose.
    },

    dropFor(windowId) {
      settle(windowId, { close: false });
    },

    settleAll(cancelled) {
      // Snapshot first: settle() deletes from `pending` mid-loop otherwise.
      for (const [windowId, entry] of [...pending]) {
        cancelled(windowId, entry.requestId);
        settle(windowId, entry.onQuit);
      }
    },
  };
}

/**
 * Which window shows the Restart-to-update question. If it reloads or closes unanswered the
 * request must be dropped, or every later restart would reuse it and never ask.
 */
export function createUpdatePromptTracker(manager: Pick<CloseRequestManager, 'dropFor'>) {
  let shownIn: number | null = null;
  return {
    shownIn(windowId: number): void { shownIn = windowId; },
    forget(windowId: number): void {
      if (shownIn !== windowId) return;
      shownIn = null;
      manager.dropFor(UPDATE_REQUEST_KEY);
    },
  };
}
