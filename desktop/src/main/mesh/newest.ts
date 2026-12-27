// Values where only the newest counts (an automation's run list, totals and results). WHY not in the records log: that log keeps every entry for good, so a value
// rewritten at every run grows it without end and a newly paired device gets all of it. Here there is one signed value per (key, name, writing device) and a newer
// one replaces the old on disk. ONLY the writer writes its own value, so there is nothing to merge and an older copy (a restored backup, a device that was off) loses
// by its time. The set's membership and removals are never kept here.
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
export const isNewestKind = (kind: string): boolean => kind === KIND_PUT || kind === KIND_SUM;
const ENTRY = 'newest';
const MAX_KEY = 128;
const MAX_NAME = 64;
const MAX_VALUE = 16_000;
/** More from one device than this is not kept: a member must not be able to fill the others' disks. */
const MAX_PER_WRITER = 2_000;
const PER_FRAME = 32;
const STORED_MS = 10_000;

export interface NewestValue { name: string; writer: string; value: string; at: number }
export interface NewestLink {
  sendLive(a: { group: string; kind: string; body: CborValue; to?: Buffer; yields?: boolean; keep?: string }): boolean;
  sendDurable(a: { group: string; kind: string; body: CborValue; to?: Buffer }): Promise<unknown>;
}
export interface NewestOptions {
  dir: string; identity: DeviceIdentity; link: NewestLink; group: string;
  signKeyFor: (device: Buffer) => Buffer | null | undefined;
  now: () => number;
  setTimeout: (fn: () => void, ms: number) => { cancel(): void };
  onChange: (key: string) => void;
}
interface Held { key: string; name: string; writer: string; value: string; entry: SignedEntry }

const slotOf = (key: string, name: string, writer: string): string => createHash('sha256').update(`${key}\0${name}\0${writer}`).digest('hex').slice(0, 32);

export class NewestValues {
  readonly #held = new Map<string, Held>();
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
      for (const f of await fs.promises.readdir(this.o.dir).catch(() => [] as string[]) /* benign: nothing kept yet */) {
        try {
          const h = this.read(parseEntry(await fs.promises.readFile(path.join(this.o.dir, f))));
          if (slotOf(h.key, h.name, h.writer) === f) this.#held.set(f, h);
        } catch { /* benign: a damaged or half-written file is as if not held, and another device sends it again */ }
      }
    });
  }

  private read(entry: SignedEntry): Held {
    if (entry.kind !== ENTRY) throw new RangeError('kind');
    const b = asMap(entry.body, ENTRY);
    return { key: asText(entry.chat, 'key', MAX_KEY), name: asText(b.name, 'name', MAX_NAME), writer: entry.device.toString('hex'), value: asText(b.value, 'value', MAX_VALUE), entry };
  }

  all(key: string): NewestValue[] {
    return [...this.#held.values()].filter((h) => h.key === key && h.value !== '').map((h) => ({ name: h.name, writer: h.writer, value: h.value, at: h.entry.at }));
  }

  /** Saved here first, then sent. True: the server holds it. */
  async put(key: string, name: string, value: string): Promise<boolean> {
    if (!key || key.length > MAX_KEY || !name || name.length > MAX_NAME || value.length > MAX_VALUE) throw new RangeError('that value cannot be held');
    const e = await this.serial(() => this.write(key, name, value, 0));
    return new Promise<boolean>((resolve) => {
      const t = this.o.setTimeout(() => resolve(false), STORED_MS);
      this.send([e]).then(() => { t.cancel(); resolve(true); }, () => { t.cancel(); resolve(false); /* benign: not stored; the next comparison carries it */ });
    });
  }

  private async write(key: string, name: string, value: string, above: number): Promise<SignedEntry> {
    const slot = slotOf(key, name, this.o.identity.deviceId.toString('hex'));
    const at = Math.max(this.o.now(), (this.#held.get(slot)?.entry.at ?? 0) + 1, above + 1);
    const entry = signEntry(this.o.identity, { kind: ENTRY, chat: key, body: { name, value }, at });
    await this.keep(slot, this.read(entry));
    this.#mine.add(slot);
    return entry;
  }

  private async keep(slot: string, h: Held): Promise<void> {
    await fs.promises.mkdir(this.o.dir, { recursive: true });
    await writeFileDurable(path.join(this.o.dir, slot), encodeEntry(h.entry));   // on disk before it counts, is sent or acknowledged
    this.#held.set(slot, h);
    this.o.onChange(h.key);
  }

  private send(entries: SignedEntry[], to?: Buffer): Promise<unknown> {
    const sends: Promise<unknown>[] = [];
    for (let i = 0; i < entries.length; i += PER_FRAME) sends.push(this.o.link.sendDurable({ group: this.o.group, kind: KIND_PUT, body: { entries: entries.slice(i, i + PER_FRAME).map((e) => Buffer.from(encodeEntry(e))) }, ...(to ? { to } : {}) }));
    return Promise.all(sends);
  }

  /** "This is what I hold": whoever holds something newer, or something not listed, sends it. `ask`: the receiver may answer with its own list. */
  announce(to?: Buffer, ask = true): void {
    // (holding nothing, it says nothing unasked: whoever holds something announces, and is answered with the empty list)
    if (!to && !this.#held.size) return;
    const have = [...this.#held].map(([slot, h]) => [slot, h.entry.at] as CborValue);
    this.o.link.sendLive({ group: this.o.group, kind: KIND_SUM, body: { have, ask }, ...(to ? { to } : {}), yields: true, keep: `newest/${to?.toString('hex') ?? ''}/${ask}` });
  }

  async onFrame(f: LinkFrame): Promise<void> {
    if (f.group !== this.o.group) return;
    if (f.header.kind === KIND_PUT) {
      for (const raw of asArray(asMap(f.body, KIND_PUT).entries, 'entries', PER_FRAME)) await this.serial(() => this.take(asBytes(raw, 'entry')));
      return;
    }
    const body = asMap(f.body, KIND_SUM);
    const theirs = new Map(asArray(body.have, 'have', 40_000).map((v) => { const [s, at] = asArray(v, 'slot', 2); return [asText(s, 'slot', 32), asUint(at, 'at')] as const; }));
    await this.serial(async () => {
      const lacking = [...this.#held].filter(([slot, h]) => (theirs.get(slot) ?? -1) < h.entry.at).map(([, h]) => h.entry);
      if (lacking.length) void this.send(lacking, f.header.from).catch(() => undefined /* benign: their next list asks again */);
      if (body.ask === true && [...theirs].some(([slot, at]) => (this.#held.get(slot)?.entry.at ?? -1) < at)) this.announce(f.header.from, false);
    });
  }

  private async take(raw: Uint8Array): Promise<void> {
    let h: Held;
    try {
      const entry = parseEntry(raw); const key = this.o.signKeyFor(entry.device);
      if (!key || !verifyEntry(entry, key)) return;
      h = this.read(entry);
    } catch { return; /* benign: not a value this build can hold; the others in the frame still count */ }
    const slot = slotOf(h.key, h.name, h.writer); const mine = this.#held.get(slot);
    if (mine && mine.entry.at >= h.entry.at) return;
    // WHY: this device is the only writer of its own values. A higher time than one written this run is from before a clock was put right or a backup restored.
    if (mine && this.#mine.has(slot)) { if (mine.value !== h.value) void this.send([await this.write(mine.key, mine.name, mine.value, h.entry.at)]).catch(() => undefined /* benign: the next comparison carries it */); return; }
    if (!mine && [...this.#held.values()].filter((x) => x.writer === h.writer).length >= MAX_PER_WRITER) return;
    await this.keep(slot, h);
  }
}
