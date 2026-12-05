// Pairs of chat copies this device CONFIRMED by content (chat-read.ts `confirmedAbsorbed`), remembered so the confirmation survives the bodies being let go.
//
// WHY: a phone on "recent" storage evicts old line bodies, and without bodies the list can no longer re-compare the lines. Showing every evicted duplicate as a second
// version would be noise a normal user meets. So once THIS device has compared an absorbed copy against its winner line by line, it writes one record here:
//   "version X, whose raw head was (lines, hash), is contained in version W's first `wRaw` lines, whose raw chain value there was `wHash`".
// It is only ever written from a real local comparison, never from a claim, relation or any word of another device.
// It stands only while ALL of this still holds (the chat list checks it each time, from facts the store keeps without bodies):
//   * X's head (lines + hash) is exactly the recorded one (a changed head or a new generation = a different version id or hash: listed);
//   * W's raw chain value at `wRaw` is still `wHash` (W was not rolled back or rewritten underneath: otherwise the lines may no longer be in W: listed).
// A missing, damaged or unreadable record means no confirmation: the copy is listed (an extra visible version is acceptable, a hidden line never is).
// Stored like the storage policy's state: one small file written durably (temp file, fsync, rename, fsync of the folder). A crash before the write loses only the record: the next
// list re-judges from content when the lines are held, and lists the copy when they are not.
import path from 'node:path';
import { readFileIfExists, writeFileDurable } from './fs-durable';
import { reportFailure } from '../report-failure';

export interface ConfirmedPair {
  /** the absorbed copy: its version (hex) and raw head when it was compared */
  x: string; xLines: number; xHash: string;
  /** the winner: its version (hex), how many RAW lines of it were compared, and the raw chain value after them */
  w: string; wRaw: number; wHash: string;
}

const HEX64 = /^[0-9a-f]{64}$/;
const valid = (p: unknown): p is ConfirmedPair => {
  const q = p as Partial<ConfirmedPair> | null;
  return !!q && typeof q.x === 'string' && q.x.length > 0 && typeof q.w === 'string' && q.w.length > 0 && Number.isSafeInteger(q.xLines) && (q.xLines as number) >= 0 && Number.isSafeInteger(q.wRaw) && (q.wRaw as number) >= 0
    && typeof q.xHash === 'string' && HEX64.test(q.xHash) && typeof q.wHash === 'string' && HEX64.test(q.wHash);
};

export class ConfirmedPairs {
  readonly #file: string;
  #pairs = new Map<string, ConfirmedPair[]>();
  #queue: Promise<unknown> = Promise.resolve();
  /** TEST SEAM: how the file is written (a test makes it fail to model a crash before the write). */
  readonly #write: (file: string, bytes: Uint8Array) => Promise<void>;
  constructor(dir: string, write: (file: string, bytes: Uint8Array) => Promise<void> = (f, b) => writeFileDurable(f, b)) { this.#file = path.join(dir, 'confirmed-pairs.json'); this.#write = write; }

  /** Load the saved records. Absent = none. Damaged = none (reported loudly; every copy is then simply listed or re-judged from its lines). */
  async start(): Promise<void> {
    this.#pairs.clear();
    const raw = await readFileIfExists(this.#file);
    if (!raw) return;
    try {
      const j = JSON.parse(raw.toString('utf8')) as { v?: unknown; pairs?: unknown };
      if (j.v !== 1 || !Array.isArray(j.pairs)) throw new Error('unknown shape');
      for (const p of j.pairs) if (valid(p)) this.#add(p);
    } catch (cause) { this.#pairs.clear(); reportFailure({ what: 'read the record of confirmed duplicate chat copies (they are listed, or re-checked from their lines, until it is written again)', cause, where: 'mesh.chat-read' }); }
  }

  /** The records for one absorbed version (hex). */
  find(x: string): readonly ConfirmedPair[] { return this.#pairs.get(x) ?? []; }

  #add(p: ConfirmedPair): void { this.#pairs.set(p.x, [...(this.#pairs.get(p.x) ?? []).filter((q) => q.w !== p.w), p]); }

  /** Remember a pair this device has just confirmed by content. Written durably before it returns; one write at a time. A write that fails is reported and thrown (the caller still has the true answer for now). */
  add(p: ConfirmedPair): Promise<void> {
    // WHY only one record per absorbed version: a newer head of the same version replaces the older (a stale record could never be valid again anyway)
    const run = async (): Promise<void> => {
      const before = this.#pairs.get(p.x);
      this.#pairs.set(p.x, [p]);
      try { await this.#write(this.#file, Buffer.from(JSON.stringify({ v: 1, pairs: [...this.#pairs.values()].flat() }))); }
      catch (e) { if (before) this.#pairs.set(p.x, before); else this.#pairs.delete(p.x); throw e; }   // not written = not remembered: the next list judges again
    };
    const r = this.#queue.then(run, run);
    this.#queue = r.catch((cause) => { reportFailure({ what: 'save the record of a confirmed duplicate chat copy (it is checked again at the next list)', cause, where: 'mesh.chat-read' }); });
    return r;
  }
}
