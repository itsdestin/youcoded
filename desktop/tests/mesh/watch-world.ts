// Test world for watching: real devices (keys, roster), real Links over the in-memory relay, real sealing and signing. Only the chat itself is fake
// (FakeChatHost stands in for the app's session code on the host).
import { generateIdentity, setIdFor, type DeviceIdentity } from '../../src/main/mesh/crypto/identity';
import { makeAddEntry, makeGenesisEntry, seenForNextEntry } from '../../src/main/mesh/crypto/roster';
import { newSetSecret } from '../../src/main/mesh/crypto/keys';
import { MemoryHub, type MemoryCarrier } from '../../src/main/mesh/carrier-memory';
import { Link } from '../../src/main/mesh/link';
import { RosterStore } from '../../src/main/mesh/roster-store';
import { GROUP_WATCH, startWatching, type HostSessionPort, type WatchClock } from '../../src/main/mesh/watch';
import type { PeerContext } from '../../src/main/mesh/watch';
import { tmp } from './helpers';

export class ManualClock implements WatchClock {
  t = 1_000;
  #timers: Array<{ at: number; fn: () => void; every?: number; dead: boolean }> = [];
  now(): number { return this.t; }
  setTimeout(fn: () => void, ms: number) { const x = { at: this.t + ms, fn, dead: false }; this.#timers.push(x); return { cancel: () => { x.dead = true; } }; }
  setInterval(fn: () => void, ms: number) { const x = { at: this.t + ms, fn, every: ms, dead: false }; this.#timers.push(x); return { cancel: () => { x.dead = true; } }; }
  /** Move time forward, firing timers in order. Real async work (frames) is let through between steps. */
  async advance(ms: number): Promise<void> {
    const end = this.t + ms;
    for (;;) {
      this.#timers = this.#timers.filter((x) => !x.dead);
      const next = this.#timers.filter((x) => x.at <= end).sort((a, b) => a.at - b.at)[0];
      if (!next) break;
      this.t = next.at;
      if (next.every) next.at += next.every; else next.dead = true;
      next.fn();
      await settle();
    }
    this.t = end;
  }
}
// WHY 60 ms and not 25: these tests wait a fixed beat for frames to cross the fake link; on a machine busy with a full verify run 25 ms was not enough (the watcher was still "connecting"). Nothing here depends on it being short.
export const settle = async (): Promise<void> => { await new Promise((r) => setTimeout(r, 60)); };

/** The chat as the host's app code would run it. Records what peers did and lets a test script a reply. */
export class FakeChatHost implements HostSessionPort {
  hosted = new Map<string, string>();       // version -> host entry
  seq = new Map<string, number>();
  calls: Array<{ peer: PeerContext; version: string; channel: string; payload: unknown }> = [];
  notes: string[] = [];
  openCalls = 0;
  /** version -> the session that runs the chat now (`null`: none runs it). Unset = the test does not care. */
  running = new Map<string, { sessionId: string; instance: string } | null>();
  openKeyOf(v: string): string | null { const s = this.running.get(v); return s ? `${s.sessionId}|${s.instance}` : null; }
  history: string[] = [];
  onCall: (c: FakeChatHost['calls'][number]) => Promise<unknown> | unknown = () => ({ accepted: true });
  publishTo: ((version: string, seq: number, push: { type: string; payload: unknown }) => void) | null = null;
  hostEntryOf(v: string): string | null { return this.hosted.get(v) ?? null; }
  async open(v: string) {
    this.openCalls++;
    const s = this.running.get(v);
    if (s === null) return { ok: false as const, gone: true };
    return { ok: true as const, reply: { ...(s ? { hostSessionId: s.sessionId, hostInstance: s.instance } : {}), ok: true, epoch: 'e1', headSeq: this.seq.get(v) ?? 0, resume: 'page', before: [], page: null, after: [], facts: { working: false }, history: [...this.history] } };
  }
  async call(peer: PeerContext, version: string, channel: string, payload: unknown) { const c = { peer, version, channel, payload }; this.calls.push(c); return this.onCall(c); }
  note(peer: PeerContext, _v: string, what: string): void { this.notes.push(`${peer.name}:${what}`); }
  /** The chat produced an event: numbered like the session record numbers them, then fanned out. */
  emit(version: string, type: string, payload: unknown): void {
    const n = (this.seq.get(version) ?? 0) + 1;
    this.seq.set(version, n);
    this.publishTo?.(version, n, { type, payload });
  }
}

export interface WatchDev { name: string; id: DeviceIdentity; hex: string; link: Link; carrier: MemoryCarrier; watching: ReturnType<typeof startWatching>; roster: RosterStore; chat: FakeChatHost; members: Set<string>; framesSeen: string[]; /** ms each watching frame takes to reach this device */ lag: number; due: number; /** false = a slower path: a frame may overtake one sent before it */ fifo: boolean; /** ms a frame of this kind is held on top of `lag`; `null` = lost */ hold?: (kind: string) => number | null }

export async function watchWorld(names: string[], o: { stranger?: boolean; beatMs?: number } = {}) {
  const hub = new MemoryHub();
  const clock = new ManualClock();
  const secret = newSetSecret();
  const ids = Object.fromEntries(names.map((n) => [n, generateIdentity()]));
  const first = ids[names[0]];
  const setId = setIdFor(first.signKey);
  const entries = [makeGenesisEntry(first, names[0], 'linux', 1)];
  for (const n of names.slice(1)) entries.push(makeAddEntry(first, { name: n, platform: 'linux', signKey: ids[n].signKey, agreeKey: ids[n].agreeKey }, seenForNextEntry(entries, first.deviceId), 2));
  const devs: Record<string, WatchDev> = {};
  const hexOf = (n: string): string => ids[n].deviceId.toString('hex');
  for (const n of names) {
    const dir = tmp(`watch-${n}-`);
    const roster = new RosterStore(dir); await roster.load();
    for (const e of entries) await roster.append(e);
    const carrier = hub.carrier(n); carrier.deviceHex = hexOf(n);
    const chat = new FakeChatHost();
    const members = new Set(names.map(hexOf));
    const framesSeen: string[] = [];
    let watching!: ReturnType<typeof startWatching>; // (assigned below; frames are routed through devs[n] so a test can swap the watching side to model a restart)
    const link = new Link({
      identity: ids[n], setId, carrier, meshDir: dir, secrets: () => new Map([[1, secret]]), signKeyFor: (d) => roster.signKeyFor(d), isRemoved: (d) => roster.isRemoved(d),
      counter: { get: () => 0, set: async () => {} },
      onFrame: async (f) => { framesSeen.push(f.header.kind); if (f.group !== GROUP_WATCH) return;
        const d = devs[n];
        const extra = d.hold ? d.hold(f.header.kind) : 0;
        if (extra === null) return;
        if (extra) { clock.setTimeout(() => void d.watching.onFrame(f), d.lag + extra); return; }
        if (!d.lag && !d.due) { await d.watching.onFrame(f); return; }
        // a slow link: every frame arrives `lag` ms late, in the order sent
        const due = d.fifo ? Math.max(clock.now() + d.lag, d.due) : clock.now() + d.lag; d.due = due;
        clock.setTimeout(() => { if (d.due === due) d.due = 0; void d.watching.onFrame(f); }, due - clock.now());
      },
    });
    await link.start([]);
    watching = startWatching({ link, port: chat, isMember: (d) => members.has(d), nameOf: (d) => names.find((x) => hexOf(x) === d) ?? d.slice(0, 6), clock, bootId: `boot-${n}-1`, appVersion: '1.0.0', beatMs: o.beatMs ?? 1000, client: { reachable: (h) => carrier.peersOn().includes(h) } });
    chat.publishTo = (v, s, p) => watching.router.publish(v, s, p);
    devs[n] = { name: n, id: ids[n], hex: hexOf(n), link, carrier, watching, roster, chat, members, framesSeen, lag: 0, due: 0, fifo: true };
  }
  return { hub, clock, devs, ids, secret, setId, hexOf };
}
