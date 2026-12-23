// The phone app's "couldn't connect" check: is the computer there at all?

/** The two "couldn't connect" sentences. */
export const PHONE_COMPUTER_TOO_OLD = 'Please update YouCoded on your computer to use remote access.';
export const PHONE_COMPUTER_UNREACHABLE = 'Unable to reach your computer: please ensure YouCoded is open and Tailscale is enabled on both devices.';
const COMPUTER_ANSWERS_TIMEOUT_MS = 3_000;

/** Does anything answer web requests there? An old computer (v1.3.3) refuses the phone app's socket and looks unreachable
*  without this. Never throws. */
export async function computerAnswers(wsUrl: string, timeoutMs = COMPUTER_ANSWERS_TIMEOUT_MS): Promise<boolean> {
  let httpUrl: string;
  try {
    const u = new URL(wsUrl);
    u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:';
    u.pathname = '/'; u.search = ''; u.hash = '';
    httpUrl = u.toString();
  } catch { return false; }
  const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = setTimeout(() => ctrl?.abort(), timeoutMs);
  try {
    await fetch(httpUrl, { mode: 'no-cors', cache: 'no-store', signal: ctrl?.signal });
    return true;
  } catch { return false; } finally { clearTimeout(timer); }
}
