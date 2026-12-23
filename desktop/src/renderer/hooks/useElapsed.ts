import { useSecondsTick } from './useSecondsTick';

/** "2m 14s"; whole minutes read as "40m". */
export function durationText(ms: number): string {
  const s = Math.floor(Math.max(0, ms) / 1000);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
  return h > 0 ? `${h}h ${m}m` : m > 0 ? (sec ? `${m}m ${sec}s` : `${m}m`) : `${sec}s`;
}

/** Counts up while something runs, then holds. A finished card starts no clock. */
export function useElapsed(startedAt: number | undefined, endedAt: number | undefined): string {
  const now = useSecondsTick(startedAt != null && endedAt == null);
  return startedAt == null ? '' : durationText((endedAt ?? now) - startedAt);
}
