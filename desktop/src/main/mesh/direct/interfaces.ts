// The ONE place that asks which addresses this device has. Everything that needs them asks here, so a platform that answers
// differently (or not at all) is handled once.
import os from 'node:os';
import { hasHost, hostCall } from '../../headless/host-bridge';

export type Interfaces = NodeJS.Dict<os.NetworkInterfaceInfo[]>;

// What the host app last answered, where the system refuses us. Empty until it has: "none known".
let told: Interfaces = {};
let askedAt = 0;
let asking: Promise<void> | null = null;
/** How old the host's answer may get before a look asks again (in the background; the look itself never waits). */
const STALE_MS = 4_000;
const ASK_MS = 3_000;

// WHY this one refusal: Android does not let an app's own programs ask (os.networkInterfaces() throws "uv_interface_addresses returned
// Unknown system error 13"). Without addresses there is no same-wifi path, and everything else must go on working.
const refused = (e: unknown): boolean => e instanceof Error && e.message.includes('uv_interface_addresses');

/** The host's rows as Node's own shape. */
function fromHost(rows: unknown): Interfaces {
  const out: Interfaces = {};
  for (const r of Array.isArray(rows) ? rows : []) {
    const { name, address, family, prefix } = (r ?? {}) as { name?: unknown; address?: unknown; family?: unknown; prefix?: unknown };
    if (typeof name !== 'string' || typeof address !== 'string' || typeof prefix !== 'number' || (family !== 4 && family !== 6)) continue;
    const bits = Math.max(0, Math.min(32, prefix));
    const netmask = family === 4 ? [0, 8, 16, 24].map((at) => (0xff << (8 - Math.max(0, Math.min(8, bits - at)))) & 0xff).join('.') : '';
    // (the phone hides hardware addresses from apps, as zeros)
    (out[name] ??= []).push({ address, netmask, family: family === 4 ? 'IPv4' : 'IPv6', internal: false, mac: '00:00:00:00:00:00', cidr: `${address}/${prefix}`, scopeid: 0 } as os.NetworkInterfaceInfo);
  }
  return out;
}

function ask(): Promise<void> {
  if (!asking) {
    askedAt = Date.now();
    asking = hostCall('networkInterfaces', {}, ASK_MS)
      .then((rows) => { told = fromHost(rows); })
      // WHY the last answer stands: one unanswered question must not close a working listener. Before the first answer that is "none known".
      .catch((e) => console.warn('[mesh] the app did not say which addresses it has:', e instanceof Error ? e.message : e))
      .finally(() => { asking = null; });
  }
  return asking;
}

export function deviceInterfaces(): Interfaces {
  try { return os.networkInterfaces(); } catch (e) {
    if (!refused(e)) throw e;
    if (hasHost() && Date.now() - askedAt >= STALE_MS) void ask();
    return told;
  }
}

/** Waits for the host's answer, where one is needed: called before the same-wifi path first starts. Never fails for a silent host. */
export async function learnDeviceInterfaces(): Promise<void> {
  try { os.networkInterfaces(); } catch (e) { if (refused(e) && hasHost()) await ask(); }
}
