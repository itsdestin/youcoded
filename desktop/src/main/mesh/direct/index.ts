// The one place that may START the same-wifi direct path, and the fence that keeps it off.
//
// OFF BY DEFAULT, TWICE OVER: a listener starts only when the mesh is on AND in TEST MODE (config.ts: never in an official build) AND the
// explicit environment variable YOUCODED_MESH_DIRECT=1 is set. Until the owner decides the user-visible parts (firewall prompts, Android local
// network permission, a settings switch, the "listening" indicator; see the report), there is no way to turn it on in a shipped app.
//
// HOW mesh/service.ts SHOULD START IT (not done here; service.ts is not touched by this piece):
//   const direct = await startDirect({ switch: sw, env: process.env, carrier: { identity, secrets, signKeyFor, bindHosts: privateInterfaceAddresses, discovery } });
//   if (direct) carrier = new PathCarrier({ relay: relayCarrier(relay) /* or null with the relay off */, direct, members: () => otherActiveMemberHexIds() });
//   // pass `carrier` as the link's carrier. REVIEW F7: call direct.revalidate() from the service's roster-change hook (where it calls link.retryPending() after a
//   // roster or secret change), so a removed device loses its socket at once; the 5 s re-check inside the carrier stays as the backstop. Call direct.refreshInterfaces() when the network changes;
//   // direct.stop() when the service stops. `members` is roster.activeDevices() minus this device, as hex ids.
import type { MeshSwitch } from '../config';
import { DirectCarrier, type DirectOptions } from './peers';
import { ManualPeers, UdpDiscovery, parsePeerList, privateInterfaceAddresses, type Discovery } from './discovery';

const DIRECT_ENV = 'YOUCODED_MESH_DIRECT';

/** Is the direct path allowed to start in this process? */
export function directAllowed(sw: MeshSwitch, env: NodeJS.ProcessEnv): boolean {
  return sw.on && sw.testMode && env[DIRECT_ENV] === '1';
}

/** Start the direct path, or return null (and open nothing) when the fence says no. */
export async function startDirect(o: { switch: MeshSwitch; env: NodeJS.ProcessEnv; carrier: DirectOptions }): Promise<DirectCarrier | null> {
  if (!directAllowed(o.switch, o.env)) return null;
  const c = new DirectCarrier(o.carrier);
  await c.start();
  return c;
}

/** Several discoveries run as one (start and stop reach each). */
function together(parts: Discovery[]): Discovery {
  return { start: (o) => { for (const p of parts) p.start(o); }, stop: () => { for (const p of parts) p.stop(); } };
}
/** The discovery the app uses when the direct path is allowed: announce and listen on the local network (multicast), through the private-range interfaces. WHY here and not left to the caller (review, two-computer run 7): nothing built one, so no
 *  announcement was ever sent, nothing was ever dialled and the two devices never connected. A phone takes its multicast lock inside UdpDiscovery.start and gives it back in stop(). The direct carrier stops it when it stops.
 *  TEST MODE ONLY, for a rig on a network that blocks multicast: `YOUCODED_MESH_DIRECT_PEERS="192.168.4.20:41000,..."` adds a fixed list of addresses to dial (the caller only passes the environment in test mode). */
export function defaultDiscovery(env: NodeJS.ProcessEnv = {}, log?: (event: string, fields?: Record<string, string>) => void): Discovery {
  const udp = new UdpDiscovery({ interfaces: () => privateInterfaceAddresses(), log });
  const list = env.YOUCODED_MESH_DIRECT_PEERS ? parsePeerList(env.YOUCODED_MESH_DIRECT_PEERS) : [];
  return list.length ? together([udp, new ManualPeers(list)]) : udp;
}
