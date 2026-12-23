// Decides when main returns credit to the PTY worker's brake (pty-worker.js flow block). A "consumer" is a
// desktop window whose terminal said it is ready; the worker owes only what the slowest live one owes. Output
// nobody can confirm is released at once. Phones are never consumers. A quiet non-owner is dropped.
const NON_OWNER_QUIET_MS = 5000;

export interface TerminalFlowDeps {
  /** Windows (webContents ids) this session's output is routed to right now. */
  targets(sessionId: string): number[];
  isOwner(sessionId: string, windowId: number): boolean;
  alive(windowId: number): boolean;
  /** Pass `chars` of credit back to the PTY worker. */
  release(sessionId: string, chars: number): void;
  now(): number;
  /** Call `gone` once when the window is destroyed or starts reloading. */
  watch(windowId: number, gone: () => void): void;
  /** Sessions that just lost a consumer because its window went away. */
  lost(sessionIds: string[]): void;
}

interface Consumer { owed: number; lastAckAt: number; }
interface Flow { workerOwed: number; consumers: Map<number, Consumer>; }

export class TerminalFlow {
  private readonly flows = new Map<string, Flow>();
  private readonly watched = new Set<number>();
  constructor(private readonly d: TerminalFlowDeps) {}

  private flow(sid: string): Flow {
    let f = this.flows.get(sid);
    if (!f) { f = { workerOwed: 0, consumers: new Map() }; this.flows.set(sid, f); }
    return f;
  }

  /** The most any live, receiving consumer still owes (0 when there is none to wait for). */
  private desired(sid: string, f: Flow): number {
    const targets = new Set(this.d.targets(sid));
    const t = this.d.now();
    const live: Array<[number, Consumer]> = [];
    for (const [wid, c] of f.consumers) {
      // Not receiving now: zeroed so a stale count cannot return if routed again.
      if (!targets.has(wid) || !this.d.alive(wid)) { c.owed = 0; continue; }
      live.push([wid, c]);
    }
    // Ignore a quiet non-owner, but never the last one: a sole target busy with a flood must
    // keep its brake.
    const quiet = (wid: number, c: Consumer) => c.owed > 0 && !this.d.isOwner(sid, wid) && t - c.lastAckAt > NON_OWNER_QUIET_MS;
    let keep = live.filter(([w, c]) => !quiet(w, c));
    if (keep.length === 0 && live.length > 0) keep = [live.reduce((a, b) => (b[1].lastAckAt > a[1].lastAckAt ? b : a))];
    let max = 0;
    for (const [, c] of keep) if (c.owed > max) max = c.owed;
    return max;
  }

  private settle(sid: string, f: Flow): void {
    const give = f.workerOwed - this.desired(sid, f);
    if (give > 0) { f.workerOwed -= give; this.d.release(sid, give); }
  }

  /** Output of `chars` was just produced (and routed to its windows, if the session is ready). */
  output(sid: string, chars: number, routed: boolean): void {
    const f = this.flow(sid);
    f.workerOwed += chars;
    if (routed) {
      const targets = this.d.targets(sid);
      for (const [wid, c] of f.consumers) {
        if (!targets.includes(wid)) continue;
        if (c.owed === 0) c.lastAckAt = this.d.now();
        c.owed += chars;
      }
    }
    this.settle(sid, f);
  }

  /** A terminal for `sid` mounted in `wid`. `backlog` = characters about to be sent to it from the pre-mount buffer. */
  ready(sid: string, wid: number, backlog: number): void {
    const f = this.flow(sid);
    // A remount forgets what THIS window had in flight; other windows get the same backlog, so
    // they owe it too.
    if (backlog > 0) { const t = this.d.targets(sid); for (const [w, c] of f.consumers) if (w !== wid && t.includes(w)) c.owed += backlog; }
    f.consumers.set(wid, { owed: backlog, lastAckAt: this.d.now() });
    if (!this.watched.has(wid)) {
      this.watched.add(wid);
      this.d.watch(wid, () => { this.watched.delete(wid); this.d.lost(this.windowGone(wid)); });
    }
    this.settle(sid, f);
  }

  /** `wid`'s terminal finished drawing `chars`. Ignored unless `wid` is a consumer of `sid`. */
  ack(sid: string, wid: number, chars: number): void {
    const f = this.flows.get(sid);
    const c = f?.consumers.get(wid);
    if (!f || !c) return;
    c.owed = Math.max(0, c.owed - chars);
    c.lastAckAt = this.d.now();
    this.settle(sid, f);
  }

  /** Is anyone live and receiving who could draw this session's output? */
  hasConsumer(sid: string): boolean {
    const f = this.flows.get(sid);
    if (!f) return false;
    const targets = this.d.targets(sid);
    for (const wid of f.consumers.keys()) if (targets.includes(wid) && this.d.alive(wid)) return true;
    return false;
  }

  windowGone(wid: number): string[] {
    const lost: string[] = [];
    for (const [sid, f] of this.flows) {
      if (f.consumers.delete(wid)) { this.settle(sid, f); lost.push(sid); }
    }
    return lost;
  }

  /** Ownership/subscriptions/windows changed: nothing may stay braked for a terminal that no longer counts. */
  recompute(): void { for (const [sid, f] of this.flows) this.settle(sid, f); }

  end(sid: string): void { this.flows.delete(sid); }
  /** Sessions currently tracked (tests: nothing must linger for a finished session). */
  tracked(): number { return this.flows.size; }
}

/** `gone` once on destroy, crash or a page navigation; NOT subframe or in-page navigation. */
export function watchWebContents(wc: { on(e: string, f: (...a: any[]) => void): unknown; removeListener(e: string, f: (...a: any[]) => void): unknown }, gone: () => void): void {
  const nav = (e: any, _url?: string, inPlace?: boolean, isMain?: boolean) => {
    const main = e?.isMainFrame ?? isMain, same = e?.isSameDocument ?? inPlace;
    if (main && !same) fire();
  };
  const fire = () => {
    wc.removeListener('destroyed', fire); wc.removeListener('render-process-gone', fire); wc.removeListener('did-start-navigation', nav);
    gone();
  };
  wc.on('destroyed', fire); wc.on('render-process-gone', fire); wc.on('did-start-navigation', nav);
}
