// In-memory carrier for tests: a hub that keeps frames per group (like the relay) and hands each device a Carrier.
// Can be taken offline per device, and can record every stored byte (to assert nothing readable is ever stored).
import { FETCH_PAGE_BYTES, isControlGroup } from '../../src/shared/mesh-protocol';
import { HoldRefused, RelayOff, type Carrier } from '../../src/main/mesh/link';
import { RELAY_MAX_HOLDS, RELAY_MAX_MESSAGES, RELAY_RATE_WINDOW_MS } from '../../src/main/mesh/relay-limits';

/** The relay's per-connection rules, modelled (review 8): more than RELAY_MAX_MESSAGES messages of any kind in the window CLOSES the connection (the client reconnects after 1 s, doubling to 30 s, as relay-client.ts does); a hold past RELAY_MAX_HOLDS in the window is refused. `now` and `timer` are the test's virtual clock. */
export interface RelayRules { now: () => number; timer: (fn: () => void, ms: number) => void }

export class MemoryHub {
  readonly groups = new Map<string, Array<{ seq: number; bytes: Buffer; from: string }>>();
  readonly lastN = new Map<string, number>(); // `${dev}/${session}` -> highest n, like the relay's per-sender numbering
  readonly members = new Map<string, MemoryCarrier>();
  /** Test hook: told each thing the relay does with a frame, in the order it happens (a failing simulation prints the list). */
  watch: ((what: 'pass' | 'deliver' | 'hold' | 'fetch', from: string, to: string, group: string, note: number) => void) | null = null;
  /** Every byte string ever stored, for "the relay cannot read it" assertions. */
  readonly stored: Buffer[] = [];
  /** Live frames handed to `pass` whose delivery has not happened yet (a real timer is waiting). The test world's `settle` is not quiet while this is above zero. */
  inflight = 0;
  /** Test hook (tests/mesh/replicator-world.ts): what the relay does with a held frame. 'drop' = it says stored and loses it; 'dup' = it stores it twice. Default: store. */
  holdFilter: ((dev: string, group: string, frame: Buffer) => 'store' | 'drop' | 'dup') | null = null;
  /** The real relay's storage share for a group that is not a chat line (wecoded-marketplace/worker/src/mesh/relay-room.ts OTHER_GROUP_MAX_BYTES, 32 MiB): when set, a hold past it is refused with `group` and a held frame is
   *  freed only once EVERY member has acknowledged it, exactly as the Worker does. null = unlimited (most tests). */
  groupQuotaBytes: number | null = null;
  /** Test hook: refuse a hold with this error (the relay said no) instead of storing it; null = store. */
  refuseHold: ((dev: string, group: string) => Error | null) | null = null;
  /** The relay's per-set holding switch (wecoded-marketplace/worker/src/mesh/relay-room.ts `holding`): false = it refuses NEW holds with `relay-off`. Live pass-through is unaffected. */
  holdingOn = true;
  /** The relay released everything in a group through this sequence number (it was kept too long): a fetch from below answers `gap`. */
  readonly floor = new Map<string, number>();
  /** The highest number each group has given out (removed messages do not free theirs). */
  readonly used = new Map<string, number>();
  releaseThrough(group: string, seq: number): void {
    this.floor.set(group, Math.max(this.floor.get(group) ?? 0, seq));
    this.groups.set(group, (this.groups.get(group) ?? []).filter((f) => f.seq > seq));
  }
  carrier(dev: string): MemoryCarrier {
    const c = new MemoryCarrier(this, dev);
    this.members.set(dev, c);
    return c;
  }
}

export class MemoryCarrier implements Carrier {
  online = true;
  /** The relay's rules for this connection; null = an unlimited relay (a test that says why). Counters for what the rules did. */
  rules: RelayRules | null = null;
  readonly relayStats: { closes: number; overLimit: number; lastClose?: { at: number; byOp: Record<string, number> } } = { closes: 0, overLimit: 0 };
  readonly #ops: Array<{ t: number; op: string }> = [];
  readonly #win: number[] = []; readonly #hwin: number[] = []; #attempts = 0; #lastClose = -1e12;
  /** The operations counted in the current window, by kind (for tests that explain a rate). */
  windowOps(): Record<string, number> { const now = this.rules?.now() ?? 0; const byOp: Record<string, number> = {}; for (const o of this.#ops) if (now - o.t < RELAY_RATE_WINDOW_MS) byOp[o.op] = (byOp[o.op] ?? 0) + 1; return byOp; }
  /** A new connection to the relay (a process restart): its counts start again. */
  newConnection(): void { this.#win.length = 0; this.#hwin.length = 0; this.#ops.length = 0; this.#attempts = 0; }
  /** Count one message (a hold if `isHold`) against the relay's rules. 'closed': the connection was cut; 'over': this hold is refused. */
  private count(isHold: boolean, op = 'other'): 'ok' | 'closed' | 'over' {
    const r = this.rules; if (!r) return 'ok';
    const now = r.now(); this.#ops.push({ t: now, op }); while (this.#ops.length && now - this.#ops[0].t >= RELAY_RATE_WINDOW_MS) this.#ops.shift();
    while (this.#win.length && now - this.#win[0] >= RELAY_RATE_WINDOW_MS) this.#win.shift();
    while (this.#hwin.length && now - this.#hwin[0] >= RELAY_RATE_WINDOW_MS) this.#hwin.shift();
    this.#win.push(now);
    if (this.#win.length > RELAY_MAX_MESSAGES) {
      this.relayStats.closes++; { const byOp: Record<string, number> = {}; for (const o of this.#ops) byOp[o.op] = (byOp[o.op] ?? 0) + 1; this.relayStats.lastClose = { at: now, byOp }; } this.#win.length = 0; this.#hwin.length = 0;
      if (now - this.#lastClose > 30_000) this.#attempts = 0;
      this.#lastClose = now; const delay = Math.min(30_000, 1000 * 2 ** this.#attempts++);
      this.online = false; r.timer(() => this.setOnline(true), delay);
      return 'closed';
    }
    if (isHold) { this.#hwin.push(now); if (this.#hwin.length > RELAY_MAX_HOLDS) { this.relayStats.overLimit++; return 'over'; } }
    return 'ok';
  }
  #ring: Array<(g: string) => void> = [];
  #conn: Array<() => void> = [];
  #pass: Array<(g: string, from: string, frame: Buffer) => void> = [];
  /** Test hook for the live lane (the world in tests/mesh/replicator-world.ts): decide what happens to each passed frame. Default: deliver now. */
  passFilter: ((g: string, to: string, frame: Buffer) => 'deliver' | 'drop' | 'dup' | number) | null = null; // a number = deliver that many ms late (so frames can arrive out of order)
  /** Live frames this carrier handed over, for tests that count traffic. */
  passed = 0;
  readonly receivedThrough = new Map<string, number>();
  constructor(private readonly hub: MemoryHub, readonly dev: string) {}
  get connected(): boolean {
    return this.online || this.stale;
  }
  /** A test's connection that died while the device slept: it still reads as up until revive() drops it. */
  stale = false;
  sleep(): void { this.online = false; this.stale = true; }
  revive(): void { if (this.stale) { this.stale = false; this.dialing = true; } }
  /** A test's connection that is still being made (see Carrier.connecting). */
  dialing = false;
  connecting(): boolean { return this.dialing; }
  setOnline(on: boolean): void {
    this.online = on;
    if (on) this.#conn.forEach((cb) => cb());
    // like the Worker at sign-in (wecoded-marketplace/worker/src/mesh/relay-room.ts ringUnread): a ring for each group this device has read before that holds something newer
    if (on) for (const [g, through] of this.receivedThrough) if ((this.hub.groups.get(g)?.at(-1)?.seq ?? 0) > through) this.#ring.forEach((cb) => cb(g));
    this.announcePresence();
  }
  /** The relay's presence-change, modelled: every other device is told this one came or went (a world calls it too when it starts a device). */
  announcePresence(): void { for (const [dev, c] of this.hub.members) if (dev !== this.dev) c.#presence.forEach((cb) => cb()); }
  #presence: Array<() => void> = [];
  /** Presence as the relay reports it: the other devices connected right now (by the 32-hex id the world stamped on them). */
  peersOn(): string[] { return this.online ? [...this.hub.members.values()].filter((c) => c !== this && c.online && c.deviceHex).map((c) => c.deviceHex as string) : []; }
  onPresence(cb: () => void): void { this.#presence.push(cb); }
  async setHolding(on: boolean): Promise<string> { if (!this.online) throw new Error('offline'); this.hub.holdingOn = on; return 'ok'; }
  holding(): boolean { return this.hub.holdingOn; }
  async dropKept(group: string, before: number): Promise<void> {
    if (!this.online) throw new Error('offline');
    if (this.count(false, 'drop') === 'closed') throw new Error('offline');
    this.hub.groups.set(group, (this.hub.groups.get(group) ?? []).filter((f) => f.from !== this.dev || f.seq >= before));
  }
  async hold(group: string, session: string, n: number, frame: Uint8Array, _line?: boolean, files?: (seq: number) => void): Promise<'stored' | 'duplicate'> {
    if (!this.online) throw new Error('offline');
    { const c = this.count(true, 'hold'); if (c === 'closed') throw new Error('offline'); if (c === 'over') throw new Error('over-limit'); }
    // the device-list group is always held (same rule as the Worker): a removal must reach a device that sleeps through it
    if (!this.hub.holdingOn && !isControlGroup(group)) throw new RelayOff();
    { const refused = this.hub.refuseHold?.(this.dev, group); if (refused) throw refused; }
    const key = `${this.dev}/${session}`;
    if (n <= (this.hub.lastN.get(key) ?? 0)) return 'duplicate';
    this.hub.lastN.set(key, n);
    this.hub.watch?.('hold', this.dev, 'relay', group, n);
    const verdict = this.hub.holdFilter ? this.hub.holdFilter(this.dev, group, Buffer.from(frame)) : 'store';
    if (verdict === 'drop') return 'stored';
    const list = this.hub.groups.get(group) ?? [];
    if (this.hub.groupQuotaBytes !== null && !_line && !isControlGroup(group) && list.reduce((n, f) => n + f.bytes.length, 0) + frame.length > this.hub.groupQuotaBytes) throw new HoldRefused('group');
    // WHY the next sequence number counts released frames too: the relay never reuses a number
    const nextSeq = (): number => Math.max(this.hub.floor.get(group) ?? 0, this.hub.used.get(group) ?? 0, list.length ? list[list.length - 1].seq : 0) + 1;
    for (let i = 0; i < (verdict === 'dup' ? 2 : 1); i++) list.push({ seq: nextSeq(), bytes: Buffer.from(frame), from: this.dev });
    this.hub.groups.set(group, list);
    this.hub.used.set(group, list[list.length - 1].seq);
    files?.(list[list.length - 1].seq);
    this.hub.stored.push(Buffer.from(frame));
    return 'stored';
  }
  async fetchAfter(group: string, seq: number, max = FETCH_PAGE_BYTES): Promise<{ frames: Array<{ seq: number; bytes: Buffer; writer: string }>; more: boolean; gap?: { through: number }; had?: number }> {
    if (!this.online) throw new Error('offline');
    if (this.count(false, 'fetch') === 'closed') throw new Error('offline');
    const floor = this.hub.floor.get(group) ?? 0;
    if (seq < floor) return { frames: [], more: false, gap: { through: floor } };
    this.hub.watch?.('fetch', 'relay', this.dev, group, seq);
    // like the Worker (wecoded-marketplace/worker/src/mesh/relay-room.ts fetchAfter): a page of at most `max` bytes, the first frame always
    const frames: Array<{ seq: number; bytes: Buffer; writer: string }> = []; let sent = 0; let more = false;
    for (const f of (this.hub.groups.get(group) ?? []).filter((x) => x.seq > seq)) {
      if (sent + f.bytes.length > Math.min(max, FETCH_PAGE_BYTES) && sent > 0) { more = true; break; }
      frames.push({ seq: f.seq, bytes: Buffer.from(f.bytes), writer: f.from }); sent += f.bytes.length;
    }
    return { frames, more, had: this.receivedThrough.get(group) ?? 0 }; // the Worker tells a read how far this device acknowledged
  }
  async received(group: string, seq: number): Promise<void> {
    if (!this.online) return; if (this.count(false, 'received') === 'closed') return;
    this.receivedThrough.set(group, seq);
    // like the Worker (wecoded-marketplace/worker/src/mesh/relay-room.ts received/dropReceived): a frame goes once every member has acknowledged it
    if (this.hub.groupQuotaBytes !== null) {
      const through = Math.min(...[...this.hub.members.values()].map((c) => c.receivedThrough.get(group) ?? 0));
      this.hub.floor.set(group, Math.max(this.hub.floor.get(group) ?? 0, through)); // (numbers are never reused)
      this.hub.groups.set(group, (this.hub.groups.get(group) ?? []).filter((f) => f.seq > through));
    }
  }
  ring(group: string): void {
    for (const [dev, c] of this.hub.members) if (dev !== this.dev && c.online) c.#ring.forEach((cb) => cb(group));
  }
  onRing(cb: (g: string) => void): void {
    this.#ring.push(cb);
  }
  /** Like the relay's `pass`: to one connected device or to all of them; never stored; offline devices simply miss it. */
  pass(group: string, to: string, frame: Uint8Array): boolean {
    if (!this.online) return false;
    if (this.count(false, 'pass') === 'closed') return false;
    const copy = Buffer.from(frame);
    const verdict = this.passFilter ? this.passFilter(group, to, copy) : 'deliver';
    this.hub.watch?.('pass', this.dev, to, group, typeof verdict === 'number' ? verdict : verdict === 'drop' ? -1 : 0);
    if (verdict === 'drop') return true; // WHY true: the relay does not tell the sender about a lost pass either
    this.passed++;
    for (const [dev, c] of this.hub.members) {
      if (dev === this.dev || !c.online) continue;
      if (to !== 'all' && c.deviceHex !== to) continue;
      // WHY a macrotask: a real pass arrives on another socket, never inside the sender's own call stack.
      for (let i = 0; i < (verdict === 'dup' ? 2 : 1); i++) { this.hub.inflight++; setTimeout(() => { try { if (c.online) this.hub.watch?.('deliver', this.dev, dev, group, copy.length); if (c.online) c.#pass.forEach((cb) => cb(group, this.deviceHex ?? this.dev, Buffer.from(copy))); } finally { this.hub.inflight--; } }, typeof verdict === 'number' ? verdict : 0); }
    }
    return true;
  }
  /** The 32-hex device id the relay would stamp; tests that address one device by id set it. Falls back to the hub name. */
  deviceHex: string | null = null;
  onPass(cb: (g: string, from: string, frame: Buffer) => void): void {
    this.#pass.push(cb);
  }
  onConnected(cb: () => void): void {
    this.#conn.push(cb);
  }
}
