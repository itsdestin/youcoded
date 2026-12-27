// Values where only the newest counts (an automation's run list, totals and results). WHY not in the records log: that log keeps every entry for good, so a value
// rewritten at every run grows it without end and a newly paired device gets all of it. Here there is one signed value per (key, name, writing device) and a newer
// one replaces the old on disk. ONLY the writer writes its own value, so there is nothing to merge and an older copy (a restored backup, a device that was off) loses
// by its number. Two numbers, on purpose: `n` only rises and orders ONE writer's copies, whatever its clock did; the entry's time is the writer's clock as it is, so a
// clock that was wrong stops counting once put right. The set's membership and removals are never kept here.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { asArray, asBytes, asMap, asText, asUint, type CborValue } from './crypto/cbor';
import { encodeEntry, parseEntry, signEntry, verifyEntry, type SignedEntry } from './crypto/roster';
import type { DeviceIdentity } from './crypto/identity';
import { writeFileDurable } from './fs-durable';
import type { LinkFrame } from './link';

const KIND_PUT = 'new.put';
const KIND_SUM = 'new.sum';
const KIND_HAVE = 'new.have';
export const isNewestKind = (kind: string): boolean => kind === KIND_PUT || kind === KIND_SUM || kind === KIND_HAVE;
const ENTRY = 'newest';
const MAX_KEY = 128;
const MAX_NAME = 64;
const MAX_VALUE = 16_000;
/** One signed value on the wire and on disk: the value in any script, its names and the signature. */
const MAX_ENTRY_BYTES = 64 * 1024;
/** More from one device than this, in values or in bytes, is not kept: all of it is on disk and in memory on every device. */
const MAX_PER_WRITER = 50_000;
const MAX_WRITER_BYTES = 16 * 1024 * 1024;
/** How far a removed writer's clock may have been ahead of the remover's for a value from before the removal to be kept. */
const REMOVAL_SKEW_MS = 10 * 60_000;
const PER_FRAME = 128;
const FRAME_BYTES = 256 * 1024;
const PER_LIST = 4_000;
/** A time further ahead than this is from a wrong clock: it is not waited past. */
const AHEAD_MS = 86_400_000;
const STORED_MS = 10_000;

export interface NewestValue { name: string; writer: string; value: string; at: number }
interface NewestLink {
  sendLive(a: { group: string; kind: string; body: CborValue; to?: Buffer; yields?: boolean; keep?: string }): boolean;
  sendDurable(a: { group: string; kind: string; body: CborValue; to?: Buffer }): Promise<unknown>;
}
export interface NewestOptions {
  dir: string; identity: DeviceIdentity; link: NewestLink; group: string;
  signKeyFor: (device: Buffer) => Buffer | null | undefined;
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => { cancel(): void };
  onChange: (key: string) => void;
  /** When a removed device was removed; undefined for one that was not. What it wrote later than that does not count. */
  removedAt?: (writer: Buffer) => number | undefined;
  /** A kept value that means nothing any more (a set that was left): deleted at the start. */
  stale?: (key: string, writer: Buffer) => boolean;
}
interface Held { key: string; name: string; writer: string; value: string; n: number; bytes: number; entry: SignedEntry }

const slotOf = (key: string, name: string, writer: string): string => createHash('sha256').update(`${key}\0${name}\0${writer}`).digest('hex').slice(0, 32);

export class NewestValues {
  readonly #held = new Map<string, Held>();
  readonly #byKey = new Map<string, Set<string>>();
  readonly #perWriter = new Map<string, { values: number; bytes: number }>();
  /** Slots this device wrote in this run. */
  readonly #mine = new Set<string>();
  #queue: Promise<unknown> = Promise.resolve();
  constructor(private readonly o: NewestOptions) {}

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn, fn);
    this.#queue = run.catch(() => undefined /* benign: the caller of `run` hears it */);
    return run;
  }

  start(): Promise<void> {
    return this.serial(async () => {
      const files = await fs.promises.readdir(this.o.dir).catch(() => [] as string[]) /* benign: nothing kept yet */;
      for (let i = 0; i < files.length; i += 64) await Promise.all(files.slice(i, i + 64).map(async (f) => {
        try {
          const raw = await fs.promises.readFile(path.join(this.o.dir, f));
          const h = this.read(parseEntry(raw), raw.length);
          if (slotOf(h.key, h.name, h.writer) !== f) return;
          if (this.o.stale?.(h.key, h.entry.device) || !this.counts()(h) || !this.fits(f, h)) await fs.promises.rm(path.join(this.o.dir, f), { force: true });
          else this.hold(f, h);
        } catch { /* benign: a damaged or half-written file is as if not held, and another device sends it again */ }
      }));
    });
  }

  private hold(slot: string, h: Held): void {
    const was = this.#held.get(slot);
    const w = this.#perWriter.get(h.writer) ?? { values: 0, bytes: 0 };
    this.#perWriter.set(h.writer, { values: w.values + (was ? 0 : 1), bytes: w.bytes + h.bytes - (was?.bytes ?? 0) });
    if (!was) (this.#byKey.get(h.key) ?? this.#byKey.set(h.key, new Set()).get(h.key)!).add(slot);
    this.#held.set(slot, h);
  }

  /** Room for this writer's value in this slot. */
  private fits(slot: string, h: Held): boolean {
    const was = this.#held.get(slot); const w = this.#perWriter.get(h.writer);
    return (was !== undefined || (w?.values ?? 0) < MAX_PER_WRITER) && (w?.bytes ?? 0) + h.bytes - (was?.bytes ?? 0) <= MAX_WRITER_BYTES;
  }

  /** Exactly the shape this build writes: anything more would be kept and passed on without ever being looked at. */
  private read(entry: SignedEntry, bytes: number): Held {
    if (entry.kind !== ENTRY || entry.seen.length || entry.must || entry.extra || bytes > MAX_ENTRY_BYTES) throw new RangeError('shape');
    const b = asMap(entry.body, ENTRY);
    if (Object.keys(b).length !== 3) throw new RangeError('shape');
    return { key: asText(entry.chat, 'key', MAX_KEY), name: asText(b.name, 'name', MAX_NAME), writer: entry.device.toString('hex'), value: asText(b.value, 'value', MAX_VALUE), n: asUint(b.n, 'n'), bytes, entry };
  }

  /** Whether a held value still counts: not one a removed device wrote after its removal. (One look per writer, however many values.) */
  private counts(): (h: Held) => boolean {
    const cut = new Map<string, number>();
    return (h) => {
      let c = cut.get(h.writer);
      if (c === undefined) cut.set(h.writer, c = (this.o.removedAt?.(h.entry.device) ?? Infinity) + REMOVAL_SKEW_MS);
      return h.entry.at <= c;
    };
  }

  private ofKey(key: string): Held[] { return [...(this.#byKey.get(key) ?? [])].map((s) => this.#held.get(s)!).filter(this.counts()); }

  all(key: string): NewestValue[] {
    return this.ofKey(key).filter((h) => h.value !== '').map((h) => ({ name: h.name, writer: h.writer, value: h.value, at: h.entry.at }));
  }

  /** Saved here first, then sent. True: the server holds it. */
  async put(key: string, name: string, value: string): Promise<boolean> {
    const e = await this.save(key, name, value);
    return new Promise<boolean>((resolve) => {
      const t = this.o.setTimeout(() => resolve(false), STORED_MS);
      this.send([e]).then(() => { t.cancel(); resolve(true); }, () => { t.cancel(); resolve(false); /* benign: not stored; the next comparison carries it */ });
    });
  }

  /** As `put`, without waiting for the server. */
  async set(key: string, name: string, value: string): Promise<SignedEntry> {
    const e = await this.save(key, name, value);
    void this.send([e]).catch(() => undefined /* benign: the next comparison carries it */);
    return e;
  }

  private save(key: string, name: string, value: string): Promise<SignedEntry> {
    if (!key || key.length > MAX_KEY || !name || name.length > MAX_NAME || value.length > MAX_VALUE) throw new RangeError('that value cannot be held');
    return this.serial(() => this.write(key, name, value, 0));
  }

  private async write(key: string, name: string, value: string, above: number): Promise<SignedEntry> {
    const slot = slotOf(key, name, this.o.identity.deviceId.toString('hex'));
    const now = this.o.now();
    // a number above every copy of this value known of (it starts at the time, so a writer whose folder was emptied is above what it wrote before)
    const n = Math.max(now, (this.#held.get(slot)?.n ?? 0) + 1, above + 1);
    // the time is later than every sensible time of this name seen from any device, so a reader that takes the latest takes this one
    const at = this.ofKey(key).reduce((m, h) => (h.name === name && h.entry.at <= now + AHEAD_MS ? Math.max(m, h.entry.at + 1) : m), now);
    const entry = signEntry(this.o.identity, { kind: ENTRY, chat: key, body: { name, value, n }, at });
    await this.keep(slot, this.read(entry, encodeEntry(entry).length));
    this.#mine.add(slot);
    return entry;
  }

  private async keep(slot: string, h: Held): Promise<void> {
    await fs.promises.mkdir(this.o.dir, { recursive: true });
    await writeFileDurable(path.join(this.o.dir, slot), encodeEntry(h.entry));   // on disk before it counts, is sent or acknowledged
    this.hold(slot, h);
    this.o.onChange(h.key);
  }

  private send(entries: SignedEntry[], to?: Buffer): Promise<unknown> {
    const sends: Promise<unknown>[] = []; let page: Buffer[] = []; let bytes = 0;
    const flush = (): void => {
      if (page.length) sends.push(this.o.link.sendDurable({ group: this.o.group, kind: KIND_PUT, body: { entries: page }, ...(to ? { to } : {}) }));
      page = []; bytes = 0;
    };
    for (const e of entries) {
      const raw = Buffer.from(encodeEntry(e));
      if (page.length >= PER_FRAME || bytes + raw.length > FRAME_BYTES) flush();
      page.push(raw); bytes += raw.length;
    }
    flush();
    return Promise.all(sends);
  }

  /** What is held, in 256 parts by the first byte of the slot, each as one short digest: equal parts cost nothing more. */
  private parts(): Array<Array<[string, number]>> {
    const out: Array<Array<[string, number]>> = Array.from({ length: 256 }, () => []);
    const counts = this.counts();
    for (const [slot, h] of this.#held) if (counts(h)) out[parseInt(slot.slice(0, 2), 16)].push([slot, h.n]);
    return out;
  }
  private static digest(part: Array<[string, number]>): Buffer {
    return part.length ? createHash('sha256').update(part.map(([s, n]) => `${s}:${n}`).sort().join()).digest().subarray(0, 8) : Buffer.alloc(8);
  }

  /** "This is what I hold", in short. Whoever differs says which values it holds there, and each side sends what the other lacks or has older. */
  announce(to?: Buffer): void {
    // (holding nothing, it says nothing unasked: whoever holds something announces, and is answered)
    if (!to && !this.#held.size) return;
    const d = Buffer.concat(this.parts().map(NewestValues.digest));
    this.o.link.sendLive({ group: this.o.group, kind: KIND_SUM, body: { d }, ...(to ? { to } : {}), yields: true, keep: `newest/${to?.toString('hex') ?? ''}` });
  }

  private sendHave(parts: number[], mine: Array<Array<[string, number]>>, ask: boolean, to: Buffer): void {
    let at = 0;
    do {
      const p: number[] = []; const have: CborValue[] = [];
      while (at < parts.length && (!p.length || have.length + mine[parts[at]].length <= PER_LIST)) { p.push(parts[at]); have.push(...mine[parts[at]] as CborValue[]); at++; }
      this.o.link.sendLive({ group: this.o.group, kind: KIND_HAVE, body: { p, have, ask }, to, yields: true, keep: `newest/${to.toString('hex')}/${ask}/${p[0]}` });
    } while (at < parts.length);
  }

  async onFrame(f: LinkFrame): Promise<void> {
    if (f.group !== this.o.group) return;
    if (f.header.kind === KIND_PUT) {
      for (const raw of asArray(asMap(f.body, KIND_PUT).entries, 'entries', PER_FRAME)) await this.serial(() => this.take(asBytes(raw, 'entry')));
      return;
    }
    const body = asMap(f.body, f.header.kind);
    if (f.header.kind === KIND_SUM) {
      const d = asBytes(body.d, 'd', 256 * 8);
      await this.serial(async () => {
        const mine = this.parts();
        const differ = mine.flatMap((part, i) => (NewestValues.digest(part).equals(d.subarray(i * 8, i * 8 + 8)) ? [] : [i]));
        if (differ.length) this.sendHave(differ, mine, true, f.header.from);
      });
      return;
    }
    const parts = asArray(body.p, 'p', 256).map((v) => asUint(v, 'part'));
    const theirs = new Map(asArray(body.have, 'have', MAX_PER_WRITER).map((v) => { const [s, at] = asArray(v, 'slot', 2); return [asText(s, 'slot', 32), asUint(at, 'n')] as const; }));
    await this.serial(async () => {
      const mine = this.parts();
      const lacking = parts.flatMap((i) => mine[i] ?? []).filter(([slot, n]) => (theirs.get(slot) ?? -1) < n).map(([slot]) => this.#held.get(slot)!.entry);
      if (lacking.length) void this.send(lacking, f.header.from).catch(() => undefined /* benign: their next list asks again */);
      if (body.ask === true && [...theirs].some(([slot, n]) => (this.#held.get(slot)?.n ?? -1) < n)) this.sendHave(parts, mine, false, f.header.from);
    });
  }

  private async take(raw: Uint8Array): Promise<void> {
    let h: Held;
    try {
      const entry = parseEntry(raw); const key = this.o.signKeyFor(entry.device);
      if (!key || !verifyEntry(entry, key)) return;
      h = this.read(entry, raw.byteLength);
      if (!this.counts()(h)) return;
    } catch { return; /* benign: not a value this build can hold; the others in the frame still count */ }
    const slot = slotOf(h.key, h.name, h.writer); const mine = this.#held.get(slot);
    if (mine && mine.n >= h.n) return;
    // WHY: this device is the only writer of its own values. A higher number than one written this run is from before a clock was put right or a backup restored.
    if (mine && this.#mine.has(slot) && mine.value !== h.value) { void this.send([await this.write(mine.key, mine.name, mine.value, h.n)]).catch(() => undefined /* benign: the next comparison carries it */); return; }
    if (!this.fits(slot, h)) return;
    await this.keep(slot, h);
  }
}
