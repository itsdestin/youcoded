import { useCallback, useEffect, useRef, useState } from 'react';
import type { AttentionSummary } from '../../../shared/types';
import type { SessionStatusColor } from '../StatusDot';
import type { PoseName } from '../mascot/mascot-poses';

/**
 * What the buddy is doing, from the status dots' colours: alert (red/amber), working (green),
 * done (fresh blue, a short wave), and while idle a glance or stretch, then sleep. Moments are
 * quieter than alert and stop as soon as a session turns red, amber or blue.
 */
export type MascotMood = 'alert' | 'working' | 'done' | 'glance' | 'stretch' | 'sleep' | 'idle';

/** In the dots' order of urgency. */
export function strongestStatus(summary: AttentionSummary | null): SessionStatusColor {
  const rank: Record<SessionStatusColor, number> = { red: 4, amber: 3, green: 2, blue: 1, gray: 0 };
  let best: SessionStatusColor = 'gray';
  for (const s of Object.values(summary?.perSession ?? {})) {
    const c = (s?.status ?? 'gray') as SessionStatusColor;
    if ((rank[c] ?? 0) > rank[best]) best = c;
  }
  return best;
}

/** 'alert' keeps BuddyMascot's own pose and bounce. */
export const MOOD_POSE: Record<MascotMood, PoseName> = {
  alert: 'shocked',
  working: 'curious',
  done: 'welcome',
  glance: 'curious',
  stretch: 'flap',
  sleep: 'sleep',
  idle: 'idle',
};

export const DONE_MS = 2400;
export const SLEEP_AFTER_MS = 4 * 60_000;
export const MOMENT_MIN_MS = 70_000;
export const MOMENT_SPREAD_MS = 60_000;
export const GLANCE_MS = 1600;
export const STRETCH_MS = 900;

/**
 * Owns its timers. A change of colour or `wake` (pointing at or pressing him) restarts the
 * quiet clock.
 */
export function useMascotMood(summary: AttentionSummary | null, reducedEffects: boolean): { mood: MascotMood; wake: () => void } {
  const status = strongestStatus(summary);
  const [beat, setBeat] = useState<'done' | 'glance' | 'stretch' | 'sleep' | null>(null);
  const [wakeTick, setWakeTick] = useState(0);
  const wake = useCallback(() => {
    setBeat((b) => (b === 'sleep' || b === 'glance' || b === 'stretch' ? null : b));
    setWakeTick((n) => n + 1);
  }, []);
  const prevStatus = useRef(status);

  useEffect(() => {
    const prev = prevStatus.current;
    prevStatus.current = status;
    if (prev === status) return;
    if (status === 'blue' && prev !== 'blue' && !reducedEffects) {
      setBeat('done');
      const t = setTimeout(() => setBeat(null), DONE_MS);
      return () => clearTimeout(t);
    }
    setBeat(null);
  }, [status, reducedEffects]);

  const quiet = (status === 'gray' || status === 'blue') && beat !== 'done';
  useEffect(() => {
    if (!quiet || reducedEffects || beat === 'sleep') return;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const sleepAt = setTimeout(() => setBeat('sleep'), SLEEP_AFTER_MS);
    timers.push(sleepAt);
    let which: 'glance' | 'stretch' = 'glance';
    const schedule = () => {
      const t = setTimeout(() => {
        const moment = which;
        which = which === 'glance' ? 'stretch' : 'glance';
        // A queued moment must not wake a sleeping buddy.
        setBeat((b) => (b === 'sleep' ? b : moment));
        timers.push(setTimeout(() => { setBeat((b) => (b === moment ? null : b)); schedule(); }, moment === 'glance' ? GLANCE_MS : STRETCH_MS));
      }, MOMENT_MIN_MS + Math.random() * MOMENT_SPREAD_MS);
      timers.push(t);
    };
    schedule();
    return () => timers.forEach(clearTimeout);
    // `beat === 'sleep'`: ordinary moments must not restart this.
  }, [quiet, reducedEffects, beat === 'sleep', wakeTick]);

  const mood: MascotMood = status === 'red' || status === 'amber' ? 'alert' : status === 'green' ? 'working' : beat ?? 'idle';
  return { mood, wake };
}
