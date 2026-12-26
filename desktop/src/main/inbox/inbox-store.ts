// <userData>/inbox.json: what the Inbox must remember across a restart.
//
// Open asks are kept because they live only in memory otherwise; a question is answered later by reopening its chat.
import { promises as fs } from 'node:fs';
import { atomicWrite } from '../atomic-write';
import { reportFailure } from '../report-failure';
import { SECRET_SHAPES } from '../secret-shapes';
import type { InboxAway, InboxBackground, InboxProvider } from '../../shared/inbox-types';

export interface SavedAsk {
  id: string;
  conversationId: string;
  name: string;
  cwd: string;
  provider: InboxProvider;
  /** The built-in assistant's model, so the chat reopens on it. */
  binding?: { providerId: string; modelId: string };
  kind: 'question' | 'permission' | 'plan';
  title: string;
  since: number;
  /** A question keeps its input so it can be drawn again; anything else keeps only the tool's name. */
  payload: Record<string, unknown>;
}

export interface InboxFile {
  /** Item id → when the snooze ends. */
  snoozes: Record<string, number>;
  asks: Record<string, SavedAsk>;
  /** Automatic continues in a row, by conversation: a finished turn or a message from the person clears it. */
  tries?: Record<string, number>;
  /** Claude Code conversations with a reply running now, and since when. What is left at the next start was cut off. */
  working?: Record<string, number>;
  cutOff?: Record<string, number>;
  // Not written yet, by conversation id unless said otherwise.
  backgrounds?: Record<string, InboxBackground>;
  jobNames?: string[];
  lastHereAt?: number;
  away?: InboxAway;
}

/** The most asks remembered; the oldest go first. */
const SAVED_ASKS_MAX = 100;

export function withoutSecrets<T>(value: T): T {
  if (typeof value === 'string') return SECRET_SHAPES.reduce((s, [shape, mark]) => s.replace(shape, mark), value as string) as T;
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(withoutSecrets) as T;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [withoutSecrets(k), withoutSecrets(v)])) as T;
}

export class InboxStore {
  data: InboxFile = { snoozes: {}, asks: {} };
  private saving: Promise<void> = Promise.resolve();
  private queued = false;
  /** Nothing is written until the file has been read, or an early save would replace it. */
  private loaded = false;

  constructor(private readonly file: string) {}

  async load(): Promise<void> {
    let text: string;
    try { text = await fs.readFile(this.file, 'utf8'); } catch (err) {
      // Any other failure leaves `loaded` false: a file that cannot be read is never written over.
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') this.loaded = true;
      else reportFailure({ what: 'read inbox.json', cause: err, where: 'Inbox' });
      return;
    }
    try {
      const read = JSON.parse(text) as Partial<InboxFile>;
      this.data = { ...read, snoozes: { ...read.snoozes }, asks: { ...read.asks } };
    } catch (err) {
      await fs.rename(this.file, `${this.file}.damaged-${Date.now()}`);
      reportFailure({ what: 'read inbox.json (the damaged file was kept beside it)', cause: err, where: 'Inbox' });
    }
    this.loaded = true;
  }

  /** Writes queue behind one another, and changes made while one waits ride along with it. */
  save(): void {
    if (!this.loaded || this.queued) return;
    this.queued = true;
    this.saving = this.saving.then(async () => {
      this.queued = false;
      const oldest = Object.values(this.data.asks).sort((a, b) => b.since - a.since).slice(SAVED_ASKS_MAX);
      for (const a of oldest) delete this.data.asks[a.id];
      try { await atomicWrite(this.file, JSON.stringify(this.data)); }
      catch (err) { reportFailure({ what: 'save inbox.json', cause: err, where: 'Inbox' }); }
    });
  }

  flush(): Promise<void> { return this.saving; }
}
