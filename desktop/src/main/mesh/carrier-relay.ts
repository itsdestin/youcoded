// The relay as a link Carrier: adapts RelayClient (shared/mesh-protocol.ts wire) to the Carrier interface in link.ts.
// No logic of its own beyond translation: the relay's `stored` / `duplicate` become 'stored' / 'duplicate', anything
// else (over-limit, refused, offline) throws so the link keeps the frame and retries.
import { FrameRefused, HoldRefused, RateRefused, RelayOff, type Carrier } from './link';
import type { RelayClient } from './relay-client';

export function relayCarrier(client: RelayClient): Carrier {
  const ringCbs: Array<(g: string) => void> = [];
  const connCbs: Array<() => void> = [];
  const passCbs: Array<(g: string, from: string, frame: Buffer) => void> = [];
  // WHY: the relay's live pass-through (shared/mesh-protocol.ts `pass`) carries the replicator's heads, wants and acks. The relay stamps `from`.
  client.on('pass', (m: { from: string; group: string; payload: Buffer }) => passCbs.forEach((cb) => cb(m.group, m.from, m.payload)));
  // WHY the doorbell, not `pass`: the relay itself rings every other connected member when it STORES a frame (numbered, no body),
  // which replaced the one-byte `pass` this carrier used to send after each hold.
  client.on('doorbell', (m: { group: string }) => ringCbs.forEach((cb) => cb(m.group)));
  client.on('ready', () => connCbs.forEach((cb) => cb()));
  // WHY a kept set of who is connected (super-host path): the keeper path offers frames only to a device that is on right now, and the holding automation needs to know whether
  // a keeper is reachable. Learned from the relay's own presence answer at connect and its presence-change messages; cleared when this connection drops.
  const on = new Set<string>(); const presCbs: Array<() => void> = [];
  const changed = (): void => presCbs.forEach((cb) => cb());
  // WHY: between signing in and the presence answer the set is empty without meaning anyone is off.
  let heard = false;
  client.on('presence-change', (m: { device: string; state: string }) => { if (m.state === 'on') on.add(m.device); else on.delete(m.device); changed(); });
  const ask = async (): Promise<string[]> => {
    const l = await client.presence();
    if (client.state !== 'ready') return l;
    const was = heard ? [...on].sort().join() : null;
    on.clear(); for (const d of l) on.add(d); heard = true; clearTimeout(again);
    // WHY only on a change: a screen told of a change asks again, and that asking comes back here
    if (was !== [...on].sort().join()) changed();
    return l;
  };
  // WHY asked again until answered: one slow moment while connecting would otherwise leave this device unable to say who is on until it reconnects, which can be days
  let again: ReturnType<typeof setTimeout> | undefined;
  const askUntilAnswered = (wait: number): void => { void ask().catch(() => { if (client.state !== 'ready' || heard) return; clearTimeout(again); again = setTimeout(() => askUntilAnswered(Math.min(wait * 2, 60_000)), wait); again.unref?.(); }); };
  client.on('ready', () => askUntilAnswered(1_000));
  client.on('state', (st: string) => { if (st === 'ready') return; clearTimeout(again); if (on.size > 0 || heard) { heard = false; on.clear(); changed(); } });
  return {
    peersOn: () => [...on],
    heard: () => heard,
    // WHY answered from the kept set once the relay has been asked on this connection: it announces every device that comes or goes, and screens ask every few seconds
    // (`fresh` asks the server all the same: before something that is hard to undo, a connection gone silent must show itself)
    askWhoIsOn: (fresh?: boolean) => (!fresh && heard && client.state === 'ready' ? Promise.resolve([...on]) : ask()),
    onPresence: (cb) => { presCbs.push(cb); },
    setHolding: (v) => client.setHolding(v),
    holding: () => client.holding,
    get connected() { return client.state === 'ready'; },
    // ('idle': the service is about to start it)
    revive: (woke?: boolean) => client.revive(woke),
    connecting: () => client.state === 'idle' || client.state === 'connecting' || client.state === 'authenticating',
    async hold(group, session, n, frame, line, files) {
      const r = await client.hold({ group, session, n, frame, ...(line ? { line: true } : {}), ...(files ? { files: true } : {}) });
      if (r.op === 'stored') { files?.(r.seq); return 'stored'; }
      if (r.op === 'duplicate') return 'duplicate';
      // the relay's holding switch is off for this set: a named, calm answer (the link keeps the frame and offers it again later), not a failure
      if (r.op === 'refused' && r.reason === 'relay-off') throw new RelayOff();
      // WHY a named error for the size limit: it can never succeed on a retry, so the link must not retry it (link.ts FrameRefused)
      if (r.op === 'over-limit' && r.why === 'frame') throw new FrameRefused('frame');
      // WHY a named, per-key error for every refusal except the rate limit, which only waits: see link.ts HoldRefused (a refused group must not stop the other groups' frames)
      if (r.op === 'over-limit' && r.why === 'rate') throw new RateRefused();
      throw new HoldRefused(r.op === 'over-limit' ? r.why : r.op === 'refused' ? r.reason : 'unknown');
    },
    dropKept: (g, before) => client.drop(g, before),
    fetchAfter: (g, seq, max) => client.fetchAfter(g, seq, max),
    received: (g, seq) => client.received(g, seq),
    // Nothing to send: the relay rings the other devices when it stores the frame (see above).
    ring: () => {},
    onRing: (cb) => { ringCbs.push(cb); },
    pass: (group, to, frame) => client.pass(group, to, frame),
    onPass: (cb) => { passCbs.push(cb); },
    onConnected: (cb) => { connCbs.push(cb); },
  };
}
