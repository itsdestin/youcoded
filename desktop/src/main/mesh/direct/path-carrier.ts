// Same-wifi direct path: choosing, per device, between the direct connection and the relay (design 5.2: "three paths, tried in this order:
// same-wifi direct; super-host; relay. A frame is byte-identical on all three"). The link sees ONE carrier; this is it.
//
// THE RULE (written once, so nobody has to guess):
//   * A frame meant for ONE device: if that device is connected directly, hand it over directly, and ONLY directly. If that fails or the device
//     is not connected directly, the relay gets it.
//   * A frame meant for EVERYONE: every directly connected device gets it directly. If every other active member is connected directly, that is
//     all (the relay is not touched, which is what "relay off" means). If any member is NOT reachable directly, the relay also stores it for
//     them, as it always did.
//   * When the relay is not reachable at all, the direct hand-over decides: taken by the connected devices = stored; nobody connected =
//     "offline", the link keeps the SAME sealed bytes and tries again.  A device out of reach then gets the frame the way it gets anything the
//     relay lost: the device layer's repeated heads and the replicator's announce-and-ask.
//   * WHY a switch in the middle of a stream loses and doubles nothing: the link seals a frame once and offers the SAME bytes on whatever
//     path is up. If the direct hand-over was not acknowledged the frame is offered again (relay or direct); if it WAS taken but the
//     acknowledgement was lost, the second copy is a repeat the receiver's replay table drops. Frames are still sent one at a time, in order.
//     What is NOT promised: that a receiver sees frames in the order sent across a switch (one may arrive by the relay after its successor arrived directly).
import { peekHeader } from '../crypto/frames';
import { RelayOff, type Carrier } from '../link';
import type { Acceptor, DirectCarrier } from './peers';

export interface PathOptions {
  /** The relay carrier, or null when this device has none (relay off in settings, or no relay configured). */
  relay: Carrier | null;
  direct: DirectCarrier;
  /** Hex ids of the OTHER active members of the set. Omitted: unknown, so a frame for everyone also goes to the relay whenever the relay is up. */
  members?: () => string[];
}

export class PathCarrier implements Carrier {
  constructor(private readonly o: PathOptions) {}
  get connected(): boolean { return this.o.direct.connected || this.o.relay?.connected === true; }

  /** Does the next send count against the relay's limits? Only when the relay is up and some member is not reachable directly (then it is the relay that carries it). */
  metered(): boolean {
    if (this.o.relay?.connected !== true) return false;
    return this.o.members ? !this.o.members().every((m) => this.o.direct.hasPeer(m)) : true;
  }

  async hold(group: string, session: string, n: number, frame: Uint8Array, line?: boolean): Promise<'stored' | 'duplicate'> {
    const { relay, direct } = this.o;
    let to: string | null = null;
    try { const h = peekHeader(Buffer.from(frame)).to; to = h ? h.toString('hex') : null; } catch { /* benign: an unreadable header is treated as meant for everyone */ }
    // Who must be reached directly for the relay to be left out: decided BEFORE the hand-over, from who is connected now.
    const missing = to ? (direct.hasPeer(to) ? [] : [to]) : this.o.members ? this.o.members().filter((m) => !direct.hasPeer(m)) : ['unknown'];
    let directOk = false;
    if (direct.connected && (to ? direct.hasPeer(to) : true)) {
      try { await direct.hold(group, session, n, frame, line); directOk = true; } catch { /* benign: a hand-over nobody acknowledged: the relay (or the next try) covers it, with the same bytes */ }
    }
    if (directOk && missing.length === 0) return 'stored';
    if (relay?.connected) {
      try { return await relay.hold(group, session, n, frame, line); }
      catch (e) {
        // The relay is switched off on purpose for this set: calm, not an error. What the direct devices took is stored; the rest wait as before.
        if (directOk && e instanceof RelayOff) return 'stored';
        throw e; // anything else: the link keeps the frame and offers it again (the direct copy, if any, is a harmless repeat)
      }
    }
    if (directOk) return 'stored'; // relay unreachable: the devices that took it have it; the others heal through heads / want
    throw new Error('offline');
  }

  pass(group: string, to: string, frame: Uint8Array): boolean {
    const { relay, direct } = this.o;
    if (to !== 'all') {
      if (direct.hasPeer(to) && direct.pass(group, to, frame)) return true;
      return relay?.pass(group, to, frame) ?? false;
    }
    let sent = direct.pass(group, 'all', frame);
    const everyoneDirect = this.o.members ? this.o.members().every((m) => direct.hasPeer(m)) : false;
    if (!everyoneDirect && relay) sent = relay.pass(group, 'all', frame) || sent;
    return sent;
  }

  fetchAfter(group: string, seq: number): ReturnType<Carrier['fetchAfter']> {
    return this.o.relay ? this.o.relay.fetchAfter(group, seq) : Promise.resolve({ frames: [], more: false });
  }
  async received(group: string, seq: number): Promise<void> { await this.o.relay?.received(group, seq); }
  ring(group: string): void { this.o.relay?.ring(group); }
  onRing(cb: (g: string) => void): void { this.o.relay?.onRing(cb); }
  onConnected(cb: () => void): void { this.o.relay?.onConnected(cb); this.o.direct.onConnected(cb); }
  onPass(cb: (g: string, from: string, frame: Buffer) => void): void { this.o.relay?.onPass(cb); this.o.direct.onPass(cb); }
  setAcceptor(a: Acceptor): void { this.o.direct.setAcceptor(a); }
}
