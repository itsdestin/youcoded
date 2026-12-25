// The running device's side of the look-only terminal: who is looking, and sending each of them what changed.
//
// WHY the figures: every frame through the relay counts against its allowance. Nothing is sent while the screen is still; while it changes, at most one
// frame per SEND_MIN_MS; and a viewer that has not confirmed the last ones gets nothing more until it does, then the NEWEST screen (never a backlog).
import { screenPatch, RUN_WIDE, type ScreenRun, type WatchScreen } from '../../../shared/watch-screen';
import type { WatchClock, Timer } from './clock';

/** The least time between two frames to one viewer. */
export const TERM_SEND_MIN_MS = 2000;
/** How often the screen is looked at (a change after a quiet spell is sent within this). */
const TERM_LOOK_MS = 500;
/** Frames a viewer may have unconfirmed before this stops sending (it confirms every second one). */
export const TERM_WINDOW = 3;
/** A viewer not heard from for this long is gone (it repeats itself every 20 s while the view is open). */
export const TERM_LEASE_MS = 45_000;
/** Unconfirmed for this long = a frame or a confirmation was lost: the whole screen again. */
const TERM_RESEND_MS = 15_000;

/** The most a screen may weigh, in bytes, so a frame of it stays well under the message limit (a screen with every character its own colour does not). */
export const TERM_MAX_BYTES = 600_000;
const bytes = (s: WatchScreen): number => Buffer.byteLength(JSON.stringify(s.lines));
/** Too big: without its colours; still too big: the newest lines only. */
export function fitScreen(screen: WatchScreen): WatchScreen {
  if (bytes(screen) <= TERM_MAX_BYTES) return screen;
  const plain = (line: ScreenRun[]): ScreenRun[] => line.reduce<ScreenRun[]>((out, [text, , , flags]) => {
    const last = out[out.length - 1]; const wide = flags & RUN_WIDE;
    if (!wide && last && !last[3]) last[0] += text; else out.push([text, null, null, wide]);
    return out;
  }, []);
  let fitted: WatchScreen = { cols: screen.cols, lines: screen.lines.map(plain) };
  while (fitted.lines.length > 1 && bytes(fitted) > TERM_MAX_BYTES) fitted = { cols: fitted.cols, lines: fitted.lines.slice(Math.ceil(fitted.lines.length / 4)) };
  return fitted;
}

/** How long after the last narrow screen stops looking before the width goes back: a glance at another app redraws nothing. */
export const TERM_WIDTH_GRACE_MS = 15_000;

interface Viewer { cols?: number; device: string; version: string; sent: WatchScreen | null; seq: number; acked: number; at: number; heard: number; gen: number | null }

export interface TermFeedDeps {
  clock: WatchClock;
  /** The chat's screen now, or null when it has none here. `gen` only moves when the screen may have. */
  screen(version: string): (WatchScreen & { gen: number }) | null;
  /** False = the chat is no longer this device's to show. */
  send(device: string, version: string, seq: number, json: string): boolean;
  /** Narrows the chat's terminal to `cols`; answers how to give that same terminal its width back. Absent = never. */
  lend?(version: string, cols: number): (() => void) | null;
}

export class TermFeed {
  readonly #by = new Map<string, Viewer>();
  #timer: Timer | null = null;
  /** version -> the width lent to it now, and the wait before it goes back. */
  readonly #lent = new Map<string, { back: () => void; wait: Timer | null }>();
  constructor(private readonly d: TermFeedDeps) {}
  get size(): number { return this.#by.size; }

  /** The viewer's word: looking (with the last frame it has), or not any more. `full` = it needs a whole screen. */
  hear(device: string, version: string, on: boolean, ack: number, full: boolean, cols?: number): void {
    const key = `${device}/${version}`;
    if (!on) { this.drop(key, TERM_WIDTH_GRACE_MS); return; }
    let v = this.#by.get(key);
    const started = !v;
    if (!v) { v = { device, version, sent: null, seq: 0, acked: 0, at: -TERM_SEND_MIN_MS, heard: 0, gen: null }; this.#by.set(key, v); }
    // WHY only on a start or a new width, never on a repeat: a size the computer set meanwhile stays
    if (started || v.cols !== cols) { v.cols = cols; this.width(version, 0); }
    v.heard = this.d.clock.now();
    if (ack <= v.seq) v.acked = Math.max(v.acked, ack);
    if (full) { v.sent = null; v.gen = null; v.acked = v.seq; }
    if (!this.#timer) this.#timer = this.d.clock.setInterval(() => this.look(), TERM_LOOK_MS);
    this.one(v);
  }
  forgetDevice(device: string): void { for (const [k, v] of this.#by) if (v.device === device) this.drop(k, 0); }
  forgetChat(version: string): void { for (const [k, v] of this.#by) if (v.version === version) this.drop(k, 0); this.giveBack(version); }
  stop(): void { for (const version of [...this.#lent.keys()]) this.giveBack(version); this.#by.clear(); this.idle(); }
  private idle(): void { this.#timer?.cancel(); this.#timer = null; }
  private drop(key: string, grace: number): void {
    const v = this.#by.get(key);
    this.#by.delete(key); if (this.#by.size === 0) this.idle();
    if (v) this.width(v.version, grace);
  }
  /** The newest narrow screen looking at the chat has its width; with none, it goes back after `grace`. */
  private width(version: string, grace: number): void {
    let cols: number | undefined;
    for (const v of this.#by.values()) if (v.version === version && v.cols !== undefined) cols = v.cols;
    const held = this.#lent.get(version);
    if (cols !== undefined) {
      held?.wait?.cancel();
      const back = this.d.lend?.(version, cols);
      if (back) this.#lent.set(version, { back, wait: null }); else this.#lent.delete(version);
    } else if (held) {
      if (grace === 0) this.giveBack(version);
      else held.wait ??= this.d.clock.setTimeout(() => this.giveBack(version), grace);
    }
  }
  private giveBack(version: string): void {
    const held = this.#lent.get(version);
    if (!held) return;
    this.#lent.delete(version); held.wait?.cancel(); held.back();
  }

  private look(): void {
    const now = this.d.clock.now();
    for (const [k, v] of this.#by) { if (now - v.heard > TERM_LEASE_MS) this.drop(k, 0); else this.one(v); }
  }

  private one(v: Viewer): void {
    const now = this.d.clock.now();
    if (now - v.at < TERM_SEND_MIN_MS) return;
    if (v.seq - v.acked >= TERM_WINDOW) {
      if (now - v.at < TERM_RESEND_MS) return;
      v.sent = null; v.gen = null; v.acked = v.seq;
    }
    const screen = this.d.screen(v.version);
    if (!screen || screen.gen === v.gen) return;
    const after = fitScreen({ cols: screen.cols, lines: screen.lines });
    const patch = screenPatch(v.sent, after);
    v.gen = screen.gen;
    if (!patch) return;
    // a failed send waits its turn like a sent one, never the next look
    if (!this.d.send(v.device, v.version, v.seq + 1, JSON.stringify(patch))) { v.gen = null; v.at = now; return; }
    v.seq += 1; v.sent = after; v.at = now;
  }
}
