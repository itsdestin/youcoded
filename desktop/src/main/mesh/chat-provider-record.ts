// Which provider an assistant ("native") chat runs on, kept durably ON THE DEVICE THAT RUNS IT.
//
// WHY: the chat's transcript records only a model id, not which provider served it. After a move the target used to remember the provider in memory only, so once it restarted, a paired device that sent to
// the chat got a refusal for a chat that was working a minute ago (the on-demand start would not guess a provider: an assistant chat is never started on another one). One small file per chat fixes that.
// WHAT is stored: a provider id (for example "openrouter"). No key, no account, no model text, nothing secret; it is not synced anywhere (it lives under this device's own Mesh folder).
// LIFE: written when the chat is moved here AND when a chat starts on this device (so a chat that never moved also survives a restart); deleted when the chat moves away.
// A file that cannot be read back is DAMAGED: the caller refuses loudly; a provider is never guessed.
import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { readFileIfExists, writeFileDurable } from './fs-durable';

export class ChatProviderRecordDamaged extends Error {
  constructor(chat: string) { super(`The recorded provider of chat ${chat.slice(0, 12)} cannot be read`); this.name = 'ChatProviderRecordDamaged'; }
}

interface Rec { v: 1; chat: string; provider: string }

export class ChatProviderRecords {
  readonly #dir: string;
  constructor(dir: string) { this.#dir = dir; }
  #file(chat: string): string { return path.join(this.#dir, `${createHash('sha256').update(chat).digest('hex').slice(0, 40)}.json`); }

  /** Write (or replace) the chat's provider. Atomic and durable. */
  async set(chat: string, provider: string): Promise<void> {
    await writeFileDurable(this.#file(chat), Buffer.from(JSON.stringify({ v: 1, chat, provider } satisfies Rec)));
  }

  /** The provider recorded for the chat, null when none was ever recorded (an old chat). Throws ChatProviderRecordDamaged for a file that is there but wrong. */
  async get(chat: string): Promise<string | null> {
    const raw = await readFileIfExists(this.#file(chat));
    if (raw === undefined) return null;
    let j: Partial<Rec> | null = null;
    try { j = JSON.parse(raw.toString('utf8')) as Partial<Rec> | null; } catch { /* benign: handled just below as damaged */ }
    // WHY the chat id is checked too: a file copied or renamed under another chat's name must not hand that chat a provider
    if (!j || j.v !== 1 || j.chat !== chat || typeof j.provider !== 'string' || j.provider.length === 0 || j.provider.length > 128) throw new ChatProviderRecordDamaged(chat);
    return j.provider;
  }

  /** Remove the record (the chat moved away). */
  async clear(chat: string): Promise<void> { await fs.promises.rm(this.#file(chat), { force: true }); }
}
