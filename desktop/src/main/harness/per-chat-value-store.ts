// One value per chat, in one JSON file under ~/.youcoded: `{ v: 1, <key>: { <sessionId>: value } }`.
//
// Keyed by session id, not written into the transcript or beside it: the transcript is append-only and synced, and a
// folder rename moves transcript files. So it is per-machine on purpose: another computer reopening the same
// conversation starts from its own default.
import type { NativeHome } from '../native-home';
import { log } from '../logger';

export class PerChatValueStore<T extends string> {
  constructor(private home: NativeHome, private file: string, private key: string, private isValid: (v: unknown) => v is T) {}

  private valuesOf(raw: unknown): Record<string, T> {
    const values = (raw as Record<string, unknown> | null)?.[this.key];
    return values && typeof values === 'object' && !Array.isArray(values) ? { ...(values as Record<string, T>) } : {};
  }

  /** Null when nothing valid was saved here, or the file is unreadable: never a guess, and never a failed resume. */
  get(sessionId: string): T | null {
    let raw: unknown;
    // readJson rethrows non-ENOENT I/O errors.
    try { raw = this.home.readJson(this.file); } catch (err) {
      log('WARN', 'PerChatValueStore', 'could not read saved chat settings; using the default', { file: this.file, error: String(err) });
      return null;
    }
    const value = this.valuesOf(raw)[sessionId];
    return this.isValid(value) ? value : null;
  }

  /** `latest` is read INSIDE the file lock: two quick picks must not let the older one land last. The lock is needed
   *  because the dev instance and the built app share ~/.youcoded. */
  async set(sessionId: string, latest: () => T): Promise<void> {
    await this.home.mutateJson(this.file, (current) => ({
      v: 1,
      [this.key]: { ...this.valuesOf(current), [sessionId]: latest() },
    }));
  }

  /** Forget this chat's saved value. WHY (Mesh): a chat that moved in from another device starts from the default, not from an older value this device once held for it. */
  async clear(sessionId: string): Promise<void> {
    await this.home.mutateJson(this.file, (current) => {
      const values = this.valuesOf(current); delete values[sessionId];
      return { v: 1, [this.key]: values };
    });
  }
}
