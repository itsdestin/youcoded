// Messages waiting in a built-in chat that could not be delivered: one file per chat, so they are still there, marked
// not sent, after the chat is moved, closed or the app restarts.
import fs from 'node:fs/promises';
import path from 'node:path';
import { log } from '../logger';
import type { ModelAttachment } from './busy-message-boundary';

export interface HeldMessage { id: string; text: string; attachments: string[]; modelAttachments?: ModelAttachment[]; at?: number }

export class HeldQueueStore {
  // WHY one chain: two changes of one chat written at once could land in either order
  #chain: Promise<unknown> = Promise.resolve();
  constructor(private readonly dir: string) {}
  private file(sessionId: string): string { return path.join(this.dir, `${encodeURIComponent(sessionId)}.json`); }
  private after<T>(fn: () => Promise<T>): Promise<T> { const next = this.#chain.then(fn, fn); this.#chain = next.catch(() => undefined /* benign: the caller gets this failure from `next`; the chain only keeps order */); return next; }

  save(sessionId: string, items: HeldMessage[]): Promise<void> {
    const rows = items.map(({ id, text, attachments, modelAttachments, at }) => ({ id, text, attachments, ...(modelAttachments ? { modelAttachments } : {}), ...(at ? { at } : {}) }));
    return this.after(async () => {
      try {
        if (!rows.length) { await fs.rm(this.file(sessionId), { force: true }); return; }
        await fs.mkdir(this.dir, { recursive: true });
        const tmp = `${this.file(sessionId)}.${process.pid}.tmp`;
        await fs.writeFile(tmp, JSON.stringify(rows), 'utf8');
        await fs.rename(tmp, this.file(sessionId));
      } catch (error) { log('ERROR', 'HeldQueue', 'could not save a waiting message', { sessionId, error: String(error) }); }
    });
  }

  load(sessionId: string): Promise<HeldMessage[]> {
    return this.after(async () => {
      try {
        const rows: unknown = JSON.parse(await fs.readFile(this.file(sessionId), 'utf8'));
        return Array.isArray(rows) ? (rows as HeldMessage[]).filter((r) => typeof r?.id === 'string' && typeof r.text === 'string' && Array.isArray(r.attachments)) : [];
      } catch (error) {
        if ((error as { code?: string }).code !== 'ENOENT') log('ERROR', 'HeldQueue', 'could not read the waiting messages', { sessionId, error: String(error) });
        return [];
      }
    });
  }
}
