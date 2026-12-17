// agy-mode.ts — changing an Antigravity chat's mode: the order the chip and Shift+Tab follow, and the change itself.
// WHY nothing is drawn ahead of the answer (Claude's and native's chips are, on a phone): the mode decides what runs without asking, so
// the chip changes only when Antigravity says it has (the `config` side update). Until then it is dimmed, like the other chips' waiting look.
import { getAgySide, setAgyModePending } from './agy-side-store';
import { raiseNotice, raiseNotRunning } from './raise-notice';
import { MODE_NOT_RUNNING, MODE_UNCHANGED } from '../utils/notice-words';

interface AgyMode { value: string; name: string }

/** The modes the app knows ask before anything risky, in the order they are offered. */
const CALM = ['default', 'accept-edits', 'plan'];
/** WHY every mode not listed above counts as loose: an update may add one that asks less, and the app cannot know. */
export const isLooseAgyMode = (mode: string): boolean => !CALM.includes(mode);

/**
 * How long the chip waits on a loose mode before switching it on. WHY a wait at all: the modes are a circle, so the way from Plan to Default
 * leads past Auto; a second press inside this time goes on without Auto ever having been on, even for a running reply.
 */
export const AUTO_SETTLE_MS = 800;

/** Default, Accept edits, Plan, then the loose ones. WHY not Antigravity's own order: it puts Auto before Plan. */
export const agyModeOrder = (modes: readonly AgyMode[]): AgyMode[] =>
  [...CALM.flatMap((value) => modes.filter((m) => m.value === value)), ...modes.filter((m) => isLooseAgyMode(m.value))];

/** The mode after `from`, or null when there is nothing to change to. */
export function nextAgyMode(sessionId: string, from = getAgySide(sessionId).modeId): string | null {
  const order = agyModeOrder(getAgySide(sessionId).config?.modes ?? []);
  // An unlisted current mode gives -1, so the cycle starts at the first one.
  const next = order[(order.findIndex((m) => m.value === from) + 1) % order.length];
  return next && next.value !== getAgySide(sessionId).modeId ? next.value : null;
}

/** Ask Antigravity for `mode`. `retry` is what "Try again" runs: the caller's own way in, so a loose mode passes its warning again. */
export async function applyAgyMode(sessionId: string, mode: string, retry: () => void): Promise<void> {
  const isOn = () => getAgySide(sessionId).modeId === mode;
  // WHY one change at a time: two would be answered in an order nobody can see.
  if (isOn() || getAgySide(sessionId).modePending) return;
  setAgyModePending(sessionId, true);
  let result: { status?: string; reason?: string } | undefined;
  try {
    result = await window.claude.native.switchModel(sessionId, { providerId: 'antigravity', modelId: '', mode }, false) as typeof result;
    if (result?.status !== 'switched') console.warn('Antigravity mode not changed:', result);
  } catch (error) {
    // Also a phone's lost reply: the computer may have changed it. The chip still shows what Antigravity last reported either way.
    console.warn('Antigravity mode not confirmed:', error);
  } finally { setAgyModePending(sessionId, false); }
  // WHY the store is asked too: after a lost reply Antigravity's own report may have arrived, and then the mode did change.
  if (result?.status === 'switched' || isOn()) return;
  if (result?.reason === 'not-live') { raiseNotRunning(sessionId, 'mode-unconfirmed', MODE_NOT_RUNNING); return; }
  raiseNotice(sessionId, 'warn', 'mode-unconfirmed', MODE_UNCHANGED, {
    actions: [{ label: 'Try again', primary: true, onClick: retry }], stillTrue: () => !isOn(), recheckEverySecond: true,
  });
}
