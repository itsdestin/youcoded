// time-zone.ts — the backend inside a phone app follows the phone's time zone.
//
// The bundled Linux has no zone of its own, so it would take UTC: the app names the zone in TZ at start
// (RuntimeInstaller.kt, BackendRunner.swift) and sends a `timezone` event when it changes.
import { onHostEvent } from './host-bridge';

/** Node re-reads TZ when it is assigned, so every later time of day is worked out on the new clock. */
export function followPhoneZone(): () => void {
  return onHostEvent((event, params) => {
    if (event !== 'timezone') return;
    const zone = (params as { zone?: unknown } | null)?.zone;
    if (typeof zone === 'string' && zone) process.env.TZ = zone;
  });
}
