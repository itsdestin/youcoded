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
  /** The list is read; nothing is answered before this. */
  readonly ready: Promise<void>;
  /** Saves go one after another, never two into the same spare file. */
  #saved: Promise<unknown> = Promise.resolve();
  constructor(private readonly file?: string) {
    this.ready = !file ? Promise.resolve() : fs.promises.readFile(file, 'utf8').then((text) => { for (const r of JSON.parse(text) as Row[]) this.#rows.set(r[0], r); }).catch(() => undefined /* benign: no file yet, or unreadable: start empty */);
  }
  has(chat: string, id: string): boolean { return this.#rows.has(`${chat}\0${id}`); }
  epochOf(chat: string, id: string): string | undefined { return this.#rows.get(`${chat}\0${id}`)?.[2]; }
  /** `take` unless these words already went under this id (then `repeat`). `took` says whether the answer of `take` means they were accepted. */
  async once<T>(chat: string, send: { id: string; words: unknown; sendEpoch?: string }, take: () => Promise<T>, took: (answer: T) => boolean, repeat: () => T): Promise<T> {
    const key = `${chat}\0${send.id}`;
    const digest = createHash('sha256').update(JSON.stringify(send.words)).digest('hex');
    await this.ready;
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
  private async add(row: Row): Promise<void> {
    this.#rows.set(row[0], row);
    while (this.#rows.size > MAX) this.#rows.delete(this.#rows.keys().next().value as string);
    const file = this.file;
    if (!file) return;
    const save = this.#saved.then(async () => {
      await fs.promises.writeFile(`${file}.tmp`, JSON.stringify([...this.#rows.values()]), { mode: 0o600 });
      await fs.promises.rename(`${file}.tmp`, file);
    });
    this.#saved = save.catch(() => undefined); // benign: the caller of this save gets the failure; this only keeps the next one going
    await save;
  }
}

/** The host port with that rule in front of every way a watching device sends a message or asks whether one arrived. */
export function withSendLedger<P extends { call(peer: never, version: string, channel: string, payload: unknown): Promise<unknown> }>(base: P, chatOf: (version: string) => string | null, sends: SendLedger): P {
  return {
    ...base,
    async call(peer: never, version: string, channel: string, payload: unknown): Promise<unknown> {
      const chat = chatOf(version);
      const perform = (): Promise<unknown> => base.call(peer, version, channel, payload);
      if (!chat) return perform();
      await sends.ready;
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
