// Keeps the iPhone screen on while any chat's assistant is writing a reply (approved by Destin, 2026-12-19).
// WHY: a locked iPhone suspends the app within seconds, which cuts a reply off mid-sentence. The backend already
// has ONE source of truth for "a reply is in progress" for every chat kind (provider chats and Claude Code box chats):
// SessionRecords' `working` fact, folded from user-message / turn-complete / user-interrupt / session-error / stop
// events and cleared when the chat closes (drop). This watches it and drives the same phone call the box's first-time
// setup uses (powerSaveBlocker -> 'keepAwake' host call -> UIApplication.isIdleTimerDisabled).

/** No reply progress for this long and the hold is let go: a stuck hold would drain the battery with the screen on. */
export const KEEP_AWAKE_CAP_MS = 30 * 60_000;
const CHECK_EVERY_MS = 60_000;

export interface KeepAwakeOptions {
  records: {
    facts(sessionId: string): { working: boolean; lastActivityAt: number } | null;
    addSummaryListener(l: (sessionId: string) => void): () => void;
  };
  /** The shared counter (electron-headless powerSaveBlocker): the screen stays on while any hold is open. */
  blocker: { start(): number; stop(id: number): void };
  now?: () => number;
  capMs?: number;
  checkEveryMs?: number;
}

export function startKeepAwakeWhileWorking(opts: KeepAwakeOptions): { stop(): void } {
  const now = opts.now ?? Date.now;
  const capMs = opts.capMs ?? KEEP_AWAKE_CAP_MS;
  // One hold per chat, so two chats replying at once keep the screen on until BOTH are done.
  const holds = new Map<string, number>();
  // Chats whose hold the safety cap let go: not re-taken until that chat's reply ends (or shows new progress).
  const capped = new Map<string, number>();
  let timer: ReturnType<typeof setInterval> | null = null;

  const release = (id: string): void => {
    const h = holds.get(id);
    if (h === undefined) return;
    holds.delete(id);
    opts.blocker.stop(h);
    if (holds.size === 0 && timer) { clearInterval(timer); timer = null; }
  };

  const check = (id: string): void => {
    const f = opts.records.facts(id); // null once the chat is closed
    if (!f || !f.working) { capped.delete(id); release(id); return; }
    if (holds.has(id)) return;
    // A chat the cap already let go stays released unless it has made progress since.
    const cappedAt = capped.get(id);
    if (cappedAt !== undefined && f.lastActivityAt <= cappedAt) return;
    if (now() - f.lastActivityAt >= capMs) return;
    capped.delete(id);
    holds.set(id, opts.blocker.start());
    if (!timer) {
      timer = setInterval(sweep, opts.checkEveryMs ?? CHECK_EVERY_MS);
      timer.unref?.();
    }
  };

  // Progress (streamed text, tools) does not change the summary, so the cap is checked on a slow timer.
  const sweep = (): void => {
    for (const id of [...holds.keys()]) {
      const f = opts.records.facts(id);
      if (!f || !f.working) { capped.delete(id); release(id); continue; }
      if (now() - f.lastActivityAt >= capMs) { capped.set(id, f.lastActivityAt); release(id); }
    }
  };

  const off = opts.records.addSummaryListener(check);
  return {
    stop() {
      off();
      for (const id of [...holds.keys()]) release(id);
      capped.clear();
      if (timer) { clearInterval(timer); timer = null; }
    },
  };
}
