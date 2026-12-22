// Whether a WebSocket upgrade may connect, from its Origin header: a browser page must share the
// Host the socket arrived on. Opaque and file:// origins (app WebViews, non-browser clients) must stay
// allowed or the phone cannot connect; every client still authenticates with its first message.

/** `host:port` (lowercased, default ports dropped) from an Origin or Host header, or null. */
function hostOf(value: string, kind: 'origin' | 'host'): string | null {
  const raw = value.trim();
  if (!raw) return null;
  try {
    const u = kind === 'origin' ? new URL(raw) : new URL(`http://${raw}`);
    // `host`, not `hostname`: the port must match too.
    return u.host.toLowerCase() || null;
  } catch {
    return null;
  }
}

import { ANDROID_PAGE_ORIGIN, IOS_PAGE_ORIGIN } from '../shared/android-page-origin';

export function isAllowedWsOrigin(origin: string | undefined | null, host: string | undefined | null): boolean {
  const o = (origin ?? '').trim();
  // Opaque origin (see file header).
  if (!o || o.toLowerCase() === 'null') return true;
  // Some engines report the page's own file:// URL instead of "null" — same case.
  if (o.toLowerCase().startsWith('file:')) return true;
  // The Android app's page is served from this private https name.
  if (o.toLowerCase() === ANDROID_PAGE_ORIGIN) return true;
  // The iPhone app's page: a private scheme only the app can serve. Refusing it blocks the iPhone.
  if (o.toLowerCase() === IOS_PAGE_ORIGIN) return true;
  const originHost = hostOf(o, 'origin');
  const hostHeaderHost = hostOf(host ?? '', 'host');
  if (!originHost || !hostHeaderHost) return false;
  return originHost === hostHeaderHost;
}
