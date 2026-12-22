// The renderer's half of PTY flow control. xterm DISCARDS input once ~50M characters are
// unparsed, so each parsed write is acked (renderer → main → pty-worker.js, which brakes the
// program): about 1M at most waits here. Nothing is dropped, except:
// - HIDDEN TERMINAL: parsing costs as much unseen, so it gets a burst, then HIDDEN_RATE; the
//   rest waits (braking the program) and is written at once when shown.
// - HIDDEN/MINIMISED WINDOW: timers stretch to ~1s and xterm's callbacks would crawl, so ack
//   on RECEIPT, keep the newest DOC_HIDDEN_CAP and write as time allows.
// Only the desktop window has the brake; a remote browser or phone writes straight through.

import { trimOldest, type TrimMemo } from '../../shared/pty-trim';

export const HIDDEN_RATE = 512 * 1024;      // characters per second, sustained, while hidden
export const HIDDEN_BURST = 1024 * 1024;    // characters that pass instantly after a quiet spell
const HIDDEN_TICK_MS = 50;           // how often a backlog is topped up
// Safety valve if a window is never braked: past this, write through.
export const HIDDEN_QUEUE_MAX = 4 * 1024 * 1024;
// Hidden window: newest characters kept (well past xterm's scrollback).
export const DOC_HIDDEN_CAP = 4 * 1024 * 1024;
// Never feed xterm more than this ahead of its callbacks while throttled.
const XTERM_PENDING_MAX = 2 * 1024 * 1024;

export interface TerminalFeederOptions {
  /** Hand text to the terminal; call `done` once it has been PARSED (xterm's write callback). */
  write(data: string, done: () => void): void;
  /** Tell main this many characters were parsed. */
  ack(chars: number): void;
  isHidden(): boolean;
  /** The whole window is hidden/minimised (timers throttled). Default: document.visibilityState. */
  isDocHidden?(): boolean;
  /** Is the terminal this feeder writes to still alive? A pump whose terminal is gone stops and releases what it owes. */
  isAlive?(): boolean;
  /** Text was cut from a hidden window's backlog and it is visible again: cursor-relative
  *  redraws need one full repaint (caller nudges the PTY size). */
  onRepaintNeeded?(): void;
  /** False where there is no upstream brake (remote browser, phone app): never hold anything back. */
  throttleHidden: boolean;
  now?(): number;
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
}

export interface TerminalFeeder {
  /** New output from the PTY. */
  push(data: string): void;
  /** The window was hidden/shown: re-read isDocHidden() now (the module listener calls this). */
  docVisibilityChanged(): void;
  /** The terminal became visible (or must catch up now): write everything queued. */
  wake(): void;
  /** The terminal is going away: release everything still owed so the program is not left braked. */
  dispose(): void;
  /** Characters waiting in the hidden backlog (tests, diagnostics). */
  queued(): number;
}

interface Item { s: string; paid: boolean; }

const feeders = new Set<() => void>();
let docListener = false;
function watchDocument(onChange: () => void): () => void {
  feeders.add(onChange);
  if (!docListener && typeof document !== 'undefined') {
    docListener = true;
    // One listener for every terminal.
    document.addEventListener('visibilitychange', () => feeders.forEach((f) => f()));
  }
  return () => feeders.delete(onChange);
}

export function createTerminalFeeder(opts: TerminalFeederOptions): TerminalFeeder {
  const now = opts.now ?? (() => performance.now());
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const docHidden = opts.isDocHidden ?? (() => typeof document !== 'undefined' && document.visibilityState === 'hidden');

  const queue: Item[] = [];
  let queuedChars = 0;
  let queuedUnpaid = 0;
  let outstanding = 0;        // written to xterm, callback not yet fired, NOT yet confirmed upstream
  let tokens = HIDDEN_BURST;
  let lastRefill = now();
  let timer: unknown = null;
  let disposed = false;
  let inXterm = 0;            // written to xterm, callback not yet fired (paid or not): xterm's own backlog
  let docWasHidden = false;
  let paidEpoch = 0;          // bumped by payAll(): writes issued earlier were already confirmed upstream
  const trimMemo: TrimMemo = { skipUntil: 0, scans: 0 };
  let trimmedSinceShown = false;   // a cut happened: ask for one repaint once the window is back and the backlog is written

  const writeNow = (data: string, paid: boolean) => {
    if (data.length === 0) return;
    const n = data.length;
    const epoch = paidEpoch;
    if (!paid) outstanding += n;
    inXterm += n;
    opts.write(data, () => {
      inXterm = Math.max(0, inXterm - n);
      // xterm caught up: feed more of a throttled backlog (callbacks fire even when timers do not).
      if (!disposed && queue.length && (docHidden() || opts.isHidden())) pump();
      // dispose()/payAll() already released everything owed.
      if (disposed || paid || epoch !== paidEpoch) return;
      outstanding -= n;
      opts.ack(n);
    });
  };

  const refill = () => {
    const t = now();
    tokens = Math.min(HIDDEN_BURST, tokens + ((t - lastRefill) / 1000) * HIDDEN_RATE);
    lastRefill = t;
  };

  const drainAll = () => {
    if (timer !== null) { clearTimer(timer); timer = null; }
    while (queue.length) { const it = queue.shift()!; writeNow(it.s, it.paid); }
    queuedChars = 0; queuedUnpaid = 0;
    tokens = HIDDEN_BURST;
    lastRefill = now();
    maybeRepaint();
  };
  const maybeRepaint = () => {
    if (trimmedSinceShown && !queue.length && !docHidden() && !opts.isHidden()) { trimmedSinceShown = false; opts.onRepaintNeeded?.(); }
  };

  // Ack everything outstanding.
  const payAll = () => {
    const owed = outstanding + queuedUnpaid;
    for (const it of queue) it.paid = true;
    outstanding = 0; queuedUnpaid = 0;
    paidEpoch++;   // writes already in xterm must not be confirmed again when their callbacks fire
    if (owed > 0) opts.ack(owed);
  };

  // Feed what the allowance and xterm's backlog permit. Also driven by push() and callbacks:
  // a hidden window's timers can stretch to a minute.
  const pump = () => {
    if (disposed) return;
    // Terminal gone: stop, leaving nothing owed.
    if (opts.isAlive && !opts.isAlive()) { api.dispose(); return; }
    if (!opts.isHidden() && !docHidden()) { drainAll(); return; }
    refill();
    while (queue.length && tokens >= 1 && inXterm < XTERM_PENDING_MAX) {
      const it = queue[0];
      const head = it.s;
      let take = Math.min(head.length, Math.floor(tokens));
      // Never split a surrogate pair.
      if (take < head.length) {
        const c = head.charCodeAt(take - 1);
        if (c >= 0xd800 && c <= 0xdbff) take += 1;
      }
      const whole = take >= head.length;
      const piece = whole ? head : head.slice(0, take);
      if (whole) queue.shift(); else it.s = head.slice(take);
      queuedChars -= piece.length;
      if (!it.paid) queuedUnpaid -= piece.length;
      tokens -= take;
      writeNow(piece, it.paid);
    }
    if (queue.length && timer === null) timer = setTimer(drainSome, HIDDEN_TICK_MS);
  };
  const drainSome = () => { timer = null; pump(); };

  const enqueue = (data: string, paid: boolean) => {
    queue.push({ s: data, paid });
    queuedChars += data.length;
    if (!paid) queuedUnpaid += data.length;
    if (timer === null) timer = setTimer(drainSome, HIDDEN_TICK_MS);
  };

  const onDocChange = () => {
    if (disposed) return;
    const h = docHidden();
    if (h === docWasHidden) return;
    docWasHidden = h;
    if (h && opts.throttleHidden) payAll();
    if (!h) { if (!opts.isHidden() && queue.length) drainAll(); else if (queue.length && timer === null) timer = setTimer(drainSome, HIDDEN_TICK_MS); maybeRepaint(); }
  };
  const unwatch = opts.throttleHidden ? watchDocument(onDocChange) : () => {};

  const api: TerminalFeeder = {
    push(data: string) {
      if (disposed || data.length === 0) return;
      if (opts.throttleHidden && docHidden()) {
        // Window out of sight: ack on receipt, keep the newest DOC_HIDDEN_CAP.
        if (!docWasHidden) { docWasHidden = true; payAll(); }
        opts.ack(data.length);
        enqueue(data, true);
        if (queuedChars > DOC_HIDDEN_CAP) {
          // Cut at a line start outside escape sequences, restoring sticky modes.
          const r = trimOldest(queue, DOC_HIDDEN_CAP, Math.floor(DOC_HIDDEN_CAP * 0.75), trimMemo);
          queuedChars += r.added - r.removed;
          if (r.repaint) trimmedSinceShown = true;   // only repainting output (relative moves / alt screen) needs the program to repaint
        }
        pump();
        return;
      }
      if (docWasHidden) { docWasHidden = false; }
      if (!opts.throttleHidden || !opts.isHidden()) {
        // Visible: straight through, after any hidden leftover so order holds.
        if (queue.length) drainAll();
        writeNow(data, false);
        return;
      }
      enqueue(data, false);
      if (queuedChars > HIDDEN_QUEUE_MAX) { drainAll(); return; }
      pump();
    },
    docVisibilityChanged: onDocChange,
    wake() {
      if (disposed) return;
      if (queue.length) drainAll(); else maybeRepaint();
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      unwatch();
      if (timer !== null) { clearTimer(timer); timer = null; }
      const owed = outstanding + queuedUnpaid;
      queue.length = 0;
      queuedChars = 0; queuedUnpaid = 0;
      outstanding = 0;
      if (owed > 0) opts.ack(owed);
    },
    queued: () => queuedChars,
  };
  return api;
}
