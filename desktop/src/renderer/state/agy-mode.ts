// agy-mode.ts — moving an Antigravity chat to its next mode: the status bar chip and Shift+Tab, on the computer and on a phone.
// WHY nothing is drawn ahead of the answer (Claude's and native's chips are, on a phone): the mode decides what runs without asking, so
// the chip changes only when Antigravity says it has (the `config` side update). Until then it is dimmed, like the other chips' waiting look.
import { getAgySide, setAgyModePending } from './agy-side-store';
import { raiseNotice } from './raise-notice';
import { MODE_UNCHANGED } from '../utils/notice-words';

/** The next mode in Antigravity's own order, or null when there is nothing to change to. */
export function nextAgyMode(sessionId: string): string | null {
  const { config, modeId } = getAgySide(sessionId);
  const modes = config?.modes ?? [];
  // An unlisted current mode gives -1, so the cycle starts at the first one.
  const next = modes[(modes.findIndex((m) => m.value === modeId) + 1) % modes.length];
  return next && next.value !== modeId ? next.value : null;
}

export async function cycleAgyMode(sessionId: string): Promise<void> {
  // WHY a second press waits for the first: both would count from the same mode and one press would be lost.
  if (getAgySide(sessionId).modePending) return;
  const mode = nextAgyMode(sessionId);
  if (!mode) return;
  setAgyModePending(sessionId, true);
  let switched = false;
  try {
    const done = await window.claude.native.switchModel(sessionId, { providerId: 'antigravity', modelId: '', mode }, false);
    switched = done?.status === 'switched';
    if (!switched) console.warn('Antigravity mode not changed:', done);
  } catch (error) {
    // Also a phone's lost reply: the computer may have changed it. The chip still shows what Antigravity last reported either way.
    console.warn('Antigravity mode not confirmed:', error);
  } finally { setAgyModePending(sessionId, false); }
  // WHY the store is asked too: after a lost reply Antigravity's own report may have arrived, and then the mode did change.
  if (!switched && getAgySide(sessionId).modeId !== mode) raiseNotice(sessionId, 'warn', 'mode-unconfirmed', MODE_UNCHANGED, { actions: [{ label: 'Try again', primary: true, onClick: () => { void cycleAgyMode(sessionId); } }] });
}
