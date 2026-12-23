// Close and the permission-mode chip as instant actions (Stop and permission answers:
// phone-actions.ts; Send: submit-outgoing.ts; all via pending-action.ts). On the computer's
// own window each returns false or does the plain thing.
import { announce } from '../utils/announce';
import { raiseNotice } from './raise-notice';
import { MODE_UNCHANGED, closeUnconfirmed } from '../utils/notice-words';
import { runPending, optimisticScreen, connected } from './pending-action';

/** Claude Code's mode key has no reply: wait this long for the record's reading. */
const MODE_SETTLE_MS = 6000;

/** Close a conversation: it leaves a phone's strip at once. `false` from the computer means
 *  already gone (finish anyway); a refusal restores it; a lost reply is settled by the
 *  computer's session list. */
export function closeSession(o: {
  id: string;
  name?: string;
  destroy: () => Promise<unknown> | void;
  /** The computer's open conversations. */
  list: () => Promise<Array<{ id: string }>>;
  /** Leaves the strip; returns an undo. */
  leave: () => () => void;
  finish: () => void;
}): void {
  if (!optimisticScreen() || !connected()) { try { void o.destroy(); } catch { /* as the desktop path */ } return; }
  const label = o.name ? `"${o.name}"` : 'that conversation';
  let restore: () => void = () => {};
  void runPending({
    key: `close:${o.id}`,
    apply() { restore = o.leave(); },
    async send() { await o.destroy(); return 'answered' as const; },
    confirm: o.finish,
    undo(reason) {
      restore();
      // The computer's reason is technical text: console only.
      if (reason.kind === 'refused' && reason.detail && !/^remote-unsupported/.test(reason.detail)) console.warn(`[close] ${label} refused:`, reason.detail);
      announce(reason.kind === 'refused'
        ? `Couldn't close ${label}. Your computer didn't accept the request.`
        // Floating: the chat may not be the open one.
        : closeUnconfirmed(label), { durationMs: 5000 });
    },
    async check() { return (await o.list()).some((s) => s.id === o.id) ? 'absent' : 'present'; },
  });
}

interface ModeScreen { sessionId: string; from: string; to: string; read: () => string | undefined; write: (mode: string) => void }

/** Cycle a native session's mode: shown at once, then whatever the computer applied. A
 *  lost reply asks the host, since a reconnect fill carries the mode only if it changed. */
export function setNativeModeNow(o: ModeScreen & { set: () => Promise<unknown>; readHost: () => Promise<unknown>; valid: readonly string[] }): boolean {
  if (!optimisticScreen() || !connected()) return false;
  void runPending({
    key: `mode:${o.sessionId}`,
    sessionId: o.sessionId,
    apply: () => o.write(o.to),
    async send() {
      const applied = await o.set();
      // The remote path reports failure as {ok:false}: anything but a known mode is a refusal.
      if (typeof applied === 'string' && o.valid.includes(applied)) { o.write(applied); return 'answered' as const; }
      return { undo: { kind: 'refused' as const } };
    },
    undo() {
      // Only if nothing newer has replaced what this change drew.
      if (o.read() === o.to) o.write(o.from);
      raiseNotice(o.sessionId, 'warn', 'mode-unconfirmed', MODE_UNCHANGED, { actions: [{ label: 'Try again', primary: true, onClick: () => { setNativeModeNow(o); } }] });
    },
    async check() {
      const mode = await o.readHost();
      if (typeof mode !== 'string' || !o.valid.includes(mode)) throw new Error('unreadable mode');
      o.write(mode);
      return mode === o.to ? 'present' : 'absent';
    },
    settleAfterMs: MODE_SETTLE_MS,
  });
  return true;
}

/** Cycle a Claude Code session's mode (Shift+Tab, no reply): shown at once on a phone, then
 *  corrected by the computer's reading (`confirmPending`), or undone after MODE_SETTLE_MS. */
export function cycleClaudeModeNow(o: ModeScreen & { sendKey: () => void; refused?: () => boolean }): boolean {
  if (!optimisticScreen() || !connected()) return false;
  // Asked here too: "Try again" comes straight back, and a card may have arrived since (Shift+Tab approves it).
  if (o.refused?.()) return true;
  void runPending({
    key: `mode:${o.sessionId}`,
    sessionId: o.sessionId,
    apply: () => o.write(o.to),
    send() { o.sendKey(); return 'sent'; },
    undo() {
      if (o.read() === o.to) o.write(o.from);
      raiseNotice(o.sessionId, 'warn', 'mode-unconfirmed', MODE_UNCHANGED, { actions: [{ label: 'Try again', primary: true, onClick: () => { cycleClaudeModeNow(o); } }] });
    },
    // Reached only when no reading arrived.
    check: () => 'absent',
    settleAfterMs: MODE_SETTLE_MS,
  });
  return true;
}
