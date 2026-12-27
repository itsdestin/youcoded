// relay-url.ts — where the app's relay is. WHY its own file and not shared/mesh-protocol.ts: that file is a byte-for-byte copy of the relay's
// own message file (tests/mesh/protocol-drift.test.ts), and the relay has no use for its own address.
import { OFFICIAL_BUILD } from '../official-build';

/** A trial build of the Android dev app names a relay on the person's own Tailscale network here. Never read by an official build. */
export function trialRelayUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return OFFICIAL_BUILD ? undefined : env.YOUCODED_MESH_TRIAL_RELAY || undefined;
}

/** True only for that very address, and only when it is an address Tailscale hands out (100.64.0.0/10), whose traffic Tailscale already encrypts. */
export function isTrialRelay(url: string): boolean {
  if (url !== trialRelayUrl()) return false;
  const u = new URL(url);
  const [a, b, c, d, ...more] = u.hostname.split('.').map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  return u.protocol === 'ws:' && more.length === 0 && a === 100 && b >= 64 && b <= 127 && c <= 255 && d <= 255;
}

/** The production relay's address. WHY undefined for now: no production relay exists yet. With the Mesh switch on and no address, the engine is in a clean state: a set of one works offline, pairing answers its existing "cannot reach" state, nothing throws. Only a rig (test mode) can supply another address. */
export const MESH_RELAY_URL: string | undefined = undefined;
