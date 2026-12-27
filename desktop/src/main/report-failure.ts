import { log } from './logger';

// Main-process twin of renderer/utils/report-failure.ts: logs the real cause to desktop.log (feeds bug
// reports) and shows nothing. To tell the person, return the failure to the screen.
const DEDUPE_MS = 30_000;
const lastLogged = new Map<string, number>();

/** `scope` names what the failure is about (a project id): two projects with the same failure are two reports, not one (review S2). The cause is part of the key too. */
export function reportFailure(r: { what: string; cause?: unknown; where: string; scope?: string }): void {
  const msg0 = r.cause instanceof Error ? r.cause.message : typeof r.cause === 'string' ? r.cause : '';
  const key = `${r.where}|${r.scope ?? ''}|${r.what}|${msg0}`;
  const now = Date.now();
  if ((lastLogged.get(key) ?? -Infinity) > now - DEDUPE_MS) return;
  lastLogged.set(key, now);
  const msg = r.cause instanceof Error ? r.cause.message : typeof r.cause === 'string' ? r.cause : undefined;
  log('WARN', r.where, `couldn't ${r.what}`, msg ? { cause: msg } : undefined);
}

/** Tests only. */
export function resetFailureDedupeForTests(): void { lastLogged.clear(); }
