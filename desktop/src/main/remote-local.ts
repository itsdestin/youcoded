// remote-local.ts — the socket door's local mode, used by the Android app's own backend.
//
// The Android app runs this backend headless; its WebView is the only screen. Local mode listens on 127.0.0.1
// and signs in only a client with this run's token, which the channel table treats as the OWNER.
import { timingSafeEqual } from 'crypto';
import type { DesktopServices } from './ipc/channel-def';

export interface LocalModeOptions { port: number; token: string }

/** True only for this run's token, compared in constant time. */
export function localTokenMatches(given: unknown, want: string): boolean {
  const a = Buffer.from(typeof given === 'string' ? given : '');
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** What a window would get, for the owner's page: every "tell the windows/phones" goes to the sockets. */
export function ownerDesktopServices(o: {
  broadcast: (message: { type: string; payload: unknown }) => void;
  sessionRoots: () => string[];
  sessionManager: DesktopServices['sessionManager'];
}): DesktopServices {
  return {
    sendToWindows: (channel, payload) => o.broadcast({ type: channel, payload }),
    sendToPhones: (message) => o.broadcast(message),
    sessionRoots: o.sessionRoots,
    sessionManager: o.sessionManager,
  };
}
