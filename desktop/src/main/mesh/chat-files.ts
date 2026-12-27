// ONE record per chat for its file on this device (mesh move rebuild, step 4): which file, and under which "who runs it" entry it was taken up. The id the app resumes is the file's name.
// WHY one object: this was three maps in service.ts plus a note on disk, each written by hand at different places; every fix to "the chat resumed an old file" was one of them falling behind.
// WHY the placement journals (become-host.ts) are still read: they are what finishes a placement a kill left half done; a chat with a record is decided by its record unless a LATER placement exists.
import nodePath from 'path';
import { dropPending, loadAdoptions, loadAliases, loadPending, saveAdoption, savePending, type PendingFile } from './become-host';
import { descendsFrom } from './transcript-place';

type Fs = Parameters<typeof saveAdoption>[0];
const idOf = (file: string): string => nodePath.basename(file, '.jsonl');

export class ChatFiles {
  readonly #of = new Map<string, { file: string; under?: string }>();
  /** file -> chat */
  readonly #chat = new Map<string, string>();
  fileFor(chat: string): string | null { return this.#of.get(chat)?.file ?? null; }
  chatOf(file: string): string | null { return this.#chat.get(file) ?? null; }
  has(chat: string): boolean { return this.#of.has(chat); }
  /** The id the app resumes for this chat, or null when no file is recorded. */
  resumeId(chat: string): string | null { const f = this.fileFor(chat); return f ? idOf(f) : null; }
  /** The takeover the file was adopted under, if it was. */
  underOf(chat: string): string | undefined { return this.#of.get(chat)?.under; }
  *[Symbol.iterator](): IterableIterator<[string, string]> { for (const [chat, r] of this.#of) yield [chat, r.file]; }
  clear(): void { this.#of.clear(); this.#chat.clear(); }
  /** `file` is the chat's file from now on (in memory; `record` also keeps it across a restart). */
  follow(chat: string, file: string, under?: string): void {
    const old = this.#of.get(chat); if (old) this.#chat.delete(old.file);
    this.#of.set(chat, under ? { file, under } : { file }); this.#chat.set(file, chat);
  }
  /** Saved BEFORE it is believed: a restart must find the same file. */
  async record(fs: Fs, dir: string, chat: string, file: string, at: number, under?: string): Promise<void> {
    await saveAdoption(fs, dir, { v: 1, chat, file, at, ...(under ? { under } : {}) });
    this.follow(chat, file, under);
  }
  /** Noted the moment a session names its new file, BEFORE the slower check that it is this chat's: an app killed during the check still finds the file at its next start. */
  async intend(fs: Fs, dir: string, p: Omit<PendingFile, 'v'>): Promise<void> { await savePending(fs, dir, { v: 1, ...p }); }
  /** The check is over (the file was recorded, or it is not this chat's). */
  async settled(fs: Fs, dir: string, file: string): Promise<void> { await dropPending(fs, dir, file); }
  /** At start. `placed` hears every placement (old files stay known as this chat's), `adopted` every file taken up after one. */
  async load(fs: Fs, dir: string, placed: (chat: string, file: string, at: number) => void, adopted: (chat: string, file: string) => void): Promise<void> {
    this.clear();
    const last = new Map<string, number>();
    // (oldest first, so the newest takeover's file wins)
    for (const a of (await loadAliases(fs, dir)).sort((x, y) => x.at - y.at)) { this.follow(a.chat, a.dest); last.set(a.chat, a.at); placed(a.chat, a.dest, a.at); }
    // WHY the newest of the two: a file adopted after the last placement is the chat's file; a placement made after the adoption wins again (its journal is newer)
    for (const a of await loadAdoptions(fs, dir)) { if (a.at > (last.get(a.chat) ?? 0)) this.follow(a.chat, a.file, a.under); adopted(a.chat, a.file); }
    // a kill between a note and its record: the same check now, and only while the chat is still on the file that session was started on
    for (const p of await loadPending(fs, dir)) {
      const now = this.fileFor(p.chat);
      if ((now === null || now === p.from) && p.at > (last.get(p.chat) ?? 0) && await descendsFrom(p.from, p.file)) { await this.record(fs, dir, p.chat, p.file, p.at, p.under); adopted(p.chat, p.file); }
      await dropPending(fs, dir, p.file);
    }
  }
}
