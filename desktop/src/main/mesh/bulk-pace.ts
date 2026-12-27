// How many bytes of FILES may be under way to or from one other device (PROTOCOL.md "Files and live messages").
// WHY: the connection queues first in, first out beyond the sender (relay, wifi), so a question sent behind megabytes of a file arrives after them.
// Ordering at the sender cannot help; only keeping about half a second of file under way, measured from how fast its pieces arrive, can.

/** How long a live message may sit behind file bytes, on top of the link's own delay. */
const QUEUE_MS = 500;
/** The sizes a piece may be asked for in. Each divides the larger ones, so any piece starts at a multiple of its own size.
 *  WHY a little under 32, 64 ... KiB: a sealed message is padded up to the next such step (crypto/frames.ts paddedSize), so a piece of exactly 32 KiB would travel as 64. */
export const PIECE_SIZES = [31, 62, 124, 248, 744].map((k) => k * 1024);
const FLOOR = PIECE_SIZES[0];
const CEILING = 64 * 1024 * 1024;
/** A piece nobody reported back in this long is forgotten, so an abandoned transfer cannot hold the others up. */
const FORGET_MS = 30_000;
/** After this long with nothing under way, the link is measured again, delay and speed (it may be another network). */
const IDLE_MS = 30_000;

export interface PaceTicket {
  /** The piece is here (or the other side reported that it has it). */
  arrived(): void;
  /** It did not come in time: slow down. The ticket stays open (the piece is asked again). */
  late(): void;
  /** Stop counting it: the transfer ended or was given up. */
  done(): void;
  /** What it turned out to carry, when that was not known at `take`. */
  resize(bytes: number): void;
}
/** A batch of chat lines: not under the floor (holds are few, relay-limits.ts), not over what one frame carries. */
const BATCH_FLOOR = 60 * 1024;
const BATCH_CEILING = 640 * 1024;
interface Flight { bytes: number; at: number; delivered: number; who: string }
/** A transfer refused room this recently is still waiting for it (every taker asks again within a quarter second). */
const WAITING_MS = 1000;

export class BulkPace {
  #window = FLOOR;
  #delivered = 0;
  #base = Infinity;
  #idleSince = 0;
  readonly #out = new Set<Flight>();
  /** When each transfer last got room, and when each still-waiting one was last refused: whoever asks often must not get every freed place. */
  readonly #served = new Map<string, number>();
  readonly #refused = new Map<string, number>();
  #turn = 0;
  constructor(private readonly now: () => number = () => performance.now()) {}

  private underFor(who: string): number { let n = 0; for (const f of this.#out) if (f.who === who) n += f.bytes; return n; }
  /** Is another transfer waiting that was served longer ago and holds no more than this one? */
  private othersFirst(who: string, t: number): boolean {
    for (const [w, at] of this.#refused) {
      if (t - at > WAITING_MS) this.#refused.delete(w);
      else if (w !== who && (this.#served.get(w) ?? 0) < (this.#served.get(who) ?? 0) && this.underFor(w) <= this.underFor(who)) return true;
    }
    return false;
  }

  private get under(): number { let n = 0; for (const f of this.#out) n += f.bytes; return n; }

  /** Would `take(bytes)` give a ticket? One piece is always allowed, so nothing ever stops altogether. */
  hasRoom(bytes: number): boolean { return this.#out.size === 0 || this.under + bytes <= this.#window; }

  /** A ticket, or null (ask again shortly). `anyway`: the caller already found room with `hasRoom`. `who`: transfers under different names share the room in turns. */
  take(bytes: number, anyway = false, who = ''): PaceTicket | null {
    const t = this.now();
    for (const f of this.#out) if (t - f.at > FORGET_MS) { this.#out.delete(f); this.#window = FLOOR; }
    // WHY the window too: one measured on a fast link asks for megabytes at once on a slow one, and every question and answer then waits behind them
    if (this.#out.size === 0) { if (this.#idleSince && t - this.#idleSince > IDLE_MS) { this.#base = Infinity; this.#window = FLOOR; } }
    if (!anyway && (this.othersFirst(who, t) || !this.hasRoom(bytes))) { this.#refused.set(who, t); return null; }
    this.#refused.delete(who); this.#served.set(who, ++this.#turn);
    const f: Flight = { bytes, at: t, delivered: this.#delivered, who };
    this.#out.add(f);
    const release = (): boolean => { const was = this.#out.delete(f); if (was && this.#out.size === 0) this.#idleSince = this.now(); return was; };
    return {
      arrived: () => { if (release()) this.measure(f); },
      late: () => { this.#window = Math.max(FLOOR, this.#window / 2); },
      done: () => { release(); },
      resize: (n: number) => { f.bytes = n; },
    };
  }

  private measure(f: Flight): void {
    const took = Math.max(1, this.now() - f.at);
    this.#delivered += f.bytes;
    this.#base = Math.min(this.#base, took);
    // the rate this piece saw: everything that arrived while it was under way. It can only understate the link, so the window cannot overshoot.
    const fits = ((this.#delivered - f.delivered) / took) * (this.#base + QUEUE_MS);
    if (fits > this.#window) this.#window = Math.min(CEILING, fits, this.#window * 2);
    // shrink only when it really queued: a small or starved transfer also measures a low rate
    else if (took > this.#base + QUEUE_MS) this.#window = Math.max(FLOOR, fits);
    // WHY also without a higher rate: the relay's message limit can hold the rate down on a fast link; small pieces would then stay small for good.
    else if (took < this.#base + QUEUE_MS / 2 && f.bytes >= this.#window / 4) this.#window = Math.min(CEILING, this.#window * 1.25);
  }

  /** The piece size to ask for now: a few pieces fill the window, and a slow link gets small ones. */
  pieceBytes(): number {
    const want = this.#window / 2.5;
    let best = FLOOR;
    for (const s of PIECE_SIZES) if (s <= want) best = s;
    return best;
  }

  /** The size of a batch of chat lines now, or (with the relay's own ceiling) of a page of stored messages to ask it for. */
  batchBytes(ceiling = BATCH_CEILING): number { return Math.min(ceiling, Math.max(BATCH_FLOOR, Math.floor(this.#window / 2))); }
}
