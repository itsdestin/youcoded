// Turns a rejected bridge call into a readable sentence. Electron wraps messages ("Error
// invoking remote method 'x': Error: …") and remote sends "remote-unsupported: <channel>".
// The engine's own words must survive verbatim. Guard: tests/ipc-error.test.ts.
import { remoteUnsupportedMessage } from '../remote-unsupported';
import { isAndroid, isRemoteMode } from '../platform';

// The optional name is the error's `name` (a subclass arrives as "UpdateInstallError: …").
const ELECTRON_WRAPPER = /^Error invoking remote method '[^']*':\s*(?:[A-Za-z]*Error:\s*)?/;
const REMOTE_UNSUPPORTED = /^remote-unsupported:\s*(\S+)$/;

/** The phone on its own bridge. `window` checked first: tests run without a DOM. */
function onPhone(): boolean {
  return typeof window !== 'undefined' && isAndroid() && !isRemoteMode();
}

/** Remove ONLY Electron's wrapper, for callers that read a code out of the text
*  (UpdatePanel needs `remote-unsupported:` intact). */
export function stripInvokeWrapper(text: string): string {
  return text.replace(ELECTRON_WRAPPER, '');
}

/** The user-facing sentence of a rejected `window.claude.*` call. `fallback` must not guess
*  a cause. */
export function plainMessage(e: unknown, fallback = 'Something went wrong.'): string {
  // Only a real string: String(e) would show "[object Object]".
  const raw = (e as { message?: unknown } | null | undefined)?.message;
  const text = (typeof raw === 'string' ? raw : typeof e === 'string' ? e : '').trim();
  if (!text) return fallback;
  const unsupported = REMOTE_UNSUPPORTED.exec(text);
  // Both transports arrive here.
  if (unsupported) return remoteUnsupportedMessage(unsupported[1], onPhone() ? 'phone' : 'remote');
  return text.replace(ELECTRON_WRAPPER, '') || fallback;
}

/** "Couldn't <what>." with the computer's own reason when it gave one. */
export function withReason(what: string, e: unknown): string {
  const why = plainMessage(e, '');
  return why ? `Couldn't ${what}: ${why}` : `Couldn't ${what}.`;
}

/** True when the failure means "not allowed / no such feature here", not "tried and failed":
*  never a "Couldn't …" notice. */
export function isUnsupportedHere(e: unknown): boolean {
  const o = e as { code?: unknown; unsupported?: unknown; message?: unknown } | null | undefined;
  if (!o) return false;
  if (o.code === 'REMOTE_UNSUPPORTED' || o.unsupported === true) return true;
  return typeof o.message === 'string' && /remote-unsupported:\s*\S+/.test(o.message);
}
