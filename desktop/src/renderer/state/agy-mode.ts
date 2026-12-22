// agy-mode.ts: an Antigravity chat's mode, its cycle order and the change. Nothing is drawn ahead
// of the answer: the mode decides what runs without asking, so the chip changes only when
// Antigravity reports it (`config`).
import { getAgySide, setAgyModePending } from './agy-side-store';
import { raiseNotice, raiseNotRunning } from './raise-notice';
import { MODE_NOT_RUNNING, MODE_UNCHANGED } from '../utils/notice-words';

interface AgyMode { value: string; name: string }

/** The modes known to ask before anything risky, in offer order. */
const CALM = ['default', 'accept-edits', 'plan'];
/** Unlisted modes count as loose: an update may add one that asks less. */
export const isLooseAgyMode = (mode: string): boolean => !CALM.includes(mode);

/** Delay before a loose mode switches on: the modes cycle, so Plan to Default passes Auto, and a
 *  second press in time skips it. */
export const AUTO_SETTLE_MS = 800;

/** Antigravity's own order would put Auto before Plan. */
export const agyModeOrder = (modes: readonly AgyMode[]): AgyMode[] =>
  [...CALM.flatMap((value) => modes.filter((m) => m.value === value)), ...modes.filter((m) => isLooseAgyMode(m.value))];

/** The mode after `from`, or null. */
export function nextAgyMode(sessionId: string, from = getAgySide(sessionId).modeId): string | null {
  const order = agyModeOrder(getAgySide(sessionId).config?.modes ?? []);
  // An unlisted mode gives -1: start at the first.
  const next = order[(order.findIndex((m) => m.value === from) + 1) % order.length];
  return next && next.value !== getAgySide(sessionId).modeId ? next.value : null;
}

/** `retry` is the caller's own way in, so a loose mode warns again. */
export async function applyAgyMode(sessionId: string, mode: string, retry: () => void): Promise<void> {
  const isOn = () => getAgySide(sessionId).modeId === mode;
  // One change at a time.
  if (isOn() || getAgySide(sessionId).modePending) return;
  setAgyModePending(sessionId, true);
  let result: { status?: string; reason?: string } | undefined;
  try {
    result = await window.claude.native.switchModel(sessionId, { providerId: 'antigravity', modelId: '', mode }, false) as typeof result;
    if (result?.status !== 'switched') console.warn('Antigravity mode not changed:', result);
  } catch (error) {
    // Also a lost reply: the computer may have changed it.
    console.warn('Antigravity mode not confirmed:', error);
  } finally { setAgyModePending(sessionId, false); }
  // After a lost reply Antigravity's report may have arrived.
  if (result?.status === 'switched' || isOn()) return;
  if (result?.reason === 'not-live') { raiseNotRunning(sessionId, 'mode-unconfirmed', MODE_NOT_RUNNING); return; }
  raiseNotice(sessionId, 'warn', 'mode-unconfirmed', MODE_UNCHANGED, {
    actions: [{ label: 'Try again', primary: true, onClick: retry }], stillTrue: () => !isOn(), recheckEverySecond: true,
  });
}
