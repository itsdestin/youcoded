import { announceFailed } from './announce';
import { plainMessage } from './ipc-error';

// The ONE way the renderer says "that did not work": 'toast' for minor things, 'inline' when work could be lost (the caller
// draws ErrorState), 'log-only' for harmless ones. Never invents a cause.
export interface FailureReport {
  /** Plain words, no "Couldn't": "save Fast mode". */
  what: string;
  cause?: unknown;
  /** For the log: "ModelPicker.applyFast". */
  where: string;
  show: 'toast' | 'inline' | 'log-only';
}

// One telling per window, so a retry loop does not stack pop-ups.
const DEDUPE_MS = 30_000;
const lastShown = new Map<string, number>();

/** Returns the plain cause (or '') for an inline box. */
export function reportFailure(r: FailureReport): string {
  const detail = r.cause === undefined ? '' : plainMessage(r.cause, '');
  const key = `${r.where}|${r.what}`;
  const now = Date.now();
  const recent = (lastShown.get(key) ?? -Infinity) > now - DEDUPE_MS;
  if (r.show === 'toast' && !recent) { lastShown.set(key, now); announceFailed(r.what, r.cause); }
  else console.warn(`[app] ${r.where}: couldn't ${r.what}${detail ? `: ${detail}` : ''}`);
  return detail;
}

export function resetFailureDedupeForTests(): void { lastShown.clear(); }
