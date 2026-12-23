// The first-run guide's memory (localStorage): tour owed, tips armed, tips read. Keyed on a
// flag the setup WIZARD sets, not "setup complete", so existing installs never get the tour.

import { inPhoneApp } from '../../device';

const GUIDE_PENDING = 'youcoded-guide-pending';
const GUIDE_DONE = 'youcoded-guide-done';
const TIPS_ARMED = 'youcoded-tips-armed';
const TIPS_SEEN = 'youcoded-tips-seen';

function read(key: string): string | null {
  try { return typeof localStorage === 'undefined' ? null : localStorage.getItem(key); } catch { return null; }
}
function write(key: string, value: string | null): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value);
  } catch { /* a blocked store costs only the memory */ }
}

/** The wizard just finished on this install. */
export function armGuideForFreshInstall(): void {
  // The phone app has its own first-session screen and the stops are the computer's.
  if (guideOffHere()) return;
  write(GUIDE_PENDING, '1');
  write(TIPS_ARMED, '1');
}

/** Android and iPhone both report 'android'. */
export function guideOffHere(): boolean { return inPhoneApp(); }

export function isGuidePending(): boolean { return !guideOffHere() && read(GUIDE_PENDING) === '1'; }

/** A replay from Settings never re-arms it. */
export function markGuideDone(): void {
  write(GUIDE_PENDING, null);
  write(GUIDE_DONE, new Date().toISOString());
}

export function guideDoneAt(): number | null {
  const v = read(GUIDE_DONE);
  const t = v ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : null;
}

export function bumpCounter(name: 'launches' | 'sessions-started'): number {
  const key = `youcoded-guide-count-${name}`;
  const n = (parseInt(read(key) ?? '0', 10) || 0) + 1;
  write(key, String(n));
  return n;
}

// A phone armed earlier still has the key.
export function tipsArmed(): boolean { return !guideOffHere() && read(TIPS_ARMED) === '1'; }
export function setTipsArmed(on: boolean): void { write(TIPS_ARMED, on ? '1' : null); }

function seenList(): string[] {
  try { const v = JSON.parse(read(TIPS_SEEN) ?? '[]'); return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []; } catch { return []; }
}
export function tipSeen(id: string): boolean { return seenList().includes(id); }
export function markTipSeen(id: string): void {
  const list = seenList();
  if (!list.includes(id)) write(TIPS_SEEN, JSON.stringify([...list, id]));
}

// Photo-only build: the stop `shoot` wants the tour to open on; taken once.
let startAt: string | undefined;
export function setTourStart(stopId: string | undefined): void { startAt = stopId; }
export function takeTourStart(): string | undefined { const s = startAt; startAt = undefined; return s; }

export function resetGuideState(): void {
  for (const k of [GUIDE_PENDING, GUIDE_DONE, TIPS_ARMED, TIPS_SEEN, 'youcoded-guide-count-launches', 'youcoded-guide-count-sessions-started']) write(k, null);
}
