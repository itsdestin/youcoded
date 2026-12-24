// The messages this device took from a watching device, by chat and send id. WHY on disk and keyed by the CHAT: a watcher that never heard the answer may send
// the same message again, after the chat's program or this app has restarted, and it must reach the assistant at most once.
import { createHash } from 'crypto';
import fs from 'fs';

const MAX = 1000;
type Row = [key: string, digest: string, sendEpoch?: string];

export class SendLedger {
  readonly #rows = new Map<string, Row>();
  /** A send being taken right now: a repeat of it waits for the answer instead of racing it. */
  readonly #taking = new Map<string, Promise<unknown>>();
  #loaded: Promise<void> | null = null;
  #saving: Promise<void> = Promise.resolve();
  constructor(private readonly file?: string) {}
  /** Awaited before anything is looked up or taken: what was taken before a restart must be known first. */
  ready(): Promise<void> {
    return (this.#loaded ??= (async () => {
      if (!this.file) return;
      try { for (const r of JSON.parse(await fs.promises.readFile(this.file, 'utf8')) as Row[]) this.#rows.set(r[0], r); } catch { /* benign: no file yet, or unreadable: start empty */ }
    })());
  }
  has(chat: string, id: string): boolean { return this.#rows.has(`${chat}\0${id}`); }
  epochOf(chat: string, id: string): string | undefined { return this.#rows.get(`${chat}\0${id}`)?.[2]; }
  /** `take` unless these words already went under this id (then `repeat`). `took` says whether the answer of `take` means they were accepted. */
  async once<T>(chat: string, send: { id: string; words: unknown; sendEpoch?: string }, take: () => Promise<T>, took: (answer: T) => boolean, repeat: () => T): Promise<T> {
    const key = `${chat}\0${send.id}`;
    const digest = createHash('sha256').update(JSON.stringify(send.words)).digest('hex');
    await this.ready();
    while (this.#taking.has(key)) await this.#taking.get(key)!.catch(() => undefined); // benign: its own caller is told of the failure; this only orders the two
    // (different words under a used id go on to the app's own handlers, which refuse that by name)
    if (this.#rows.get(key)?.[1] === digest) return repeat();
    const run = take();
    this.#taking.set(key, run);
    try {
      const answer = await run;
      if (took(answer)) await this.add([key, digest, ...(send.sendEpoch ? [send.sendEpoch] as const : [])] as Row);
      return answer;
    } finally { this.#taking.delete(key); }
  }
  private add(row: Row): Promise<void> {
    this.#rows.set(row[0], row);
    while (this.#rows.size > MAX) this.#rows.delete(this.#rows.keys().next().value as string);
    const file = this.file;
    if (!file) return Promise.resolve();
    this.#saving = this.#saving.then(async () => {
      const tmp = `${file}.${process.pid}.tmp`;
      await fs.promises.writeFile(tmp, JSON.stringify([...this.#rows.values()]), { mode: 0o600 });
      await fs.promises.rename(tmp, file);
    }).catch(() => undefined); // benign: the message was taken, so the answer must say so; the list in memory still stops a repeat until a restart
    return this.#saving;
  }
}

/** The host port with that rule in front of every way a watching device sends a message or asks whether one arrived. */
export function withSendLedger<P extends { call(peer: never, version: string, channel: string, payload: unknown, old?: boolean, starting?: () => void): Promise<unknown> }>(base: P, chatOf: (version: string) => string | null, sends: SendLedger): P {
  return {
    ...base,
    async call(peer: never, version: string, channel: string, payload: unknown, old?: boolean, starting?: () => void): Promise<unknown> {
      const chat = chatOf(version);
      const perform = (): Promise<unknown> => base.call(peer, version, channel, payload, old, starting);
      if (!chat) return perform();
      await sends.ready();
      const p = payload as Record<string, any>;
      const status = (r: unknown): unknown => (r as { status?: unknown } | null)?.status;
      if (channel === 'session:queue-action' && p.action?.kind === 'enqueue') {
        const { sendId: id, sendEpoch, originalText, attachments } = p.action.payload;
        return sends.once(chat, { id, sendEpoch, words: [originalText, attachments] }, perform, (r) => status(r) === 'queued', () => ({ status: 'queued', duplicate: true, itemId: id, sendId: id }));
      }
      if (channel === 'native:send' && p.sendId) return sends.once(chat, { id: p.sendId, words: [p.text, p.attachments] }, perform, (r) => status(r) === 'sent' || status(r) === 'queued', () => ({ status: 'queued', duplicate: true, queueId: p.sendId }));
      if (channel === 'session:claude-control' && p.kind === 'send-text') return sends.once(chat, { id: p.sendId, words: [p.text, []] }, perform, (r) => status(r) === 'accepted', () => ({ status: 'accepted' }));
      // "did you get it?" about a send taken before a restart: the session's own records are new, this list is not
      const epoch = channel === 'session:queue-action' && p.action?.kind === 'lookup' ? sends.epochOf(chat, p.action.sendId) : undefined;
      if (epoch) return { status: 'lookup', found: true, identity: { queueId: p.action.queueId, sendEpoch: epoch } };
      if (channel === 'session:send-outcomes') {
        const out = (await perform()) as { outcomes?: Record<string, string> } | null;
        for (const id of (p.ids ?? []) as string[]) if (out?.outcomes && sends.has(chat, id)) out.outcomes[id] = 'received';
        return out;
      }
      return perform();
    },
  };
}
