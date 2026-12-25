// API keys: keychain-encrypted blobs in userData, NEVER ~/.youcoded (it may sync; ciphertext is
// machine-bound). providers.json holds only the secretRef; plaintext never touches disk
// (pinned by tests/secrets-store.test.ts).
import * as path from 'path';
import { KeychainHelperError, KeychainTransportError } from './keychain-client';
import type { SecretStorage } from './recoverable-safe-storage';
import { ulid } from 'ulid';
import { keychainError, SECRET_STORAGE_UNAVAILABLE_MESSAGE, SECRET_DECRYPTION_FAILED_MESSAGE } from './secret-storage-errors';
import { mutateFileUnderLock } from '../artifacts/cas-write';
import { parseStoreText, readStoreFile, readStoreFileAsync, StoreShapeError } from '../store-file';

const FILE = 'native-secrets.json';

// Each attempt waits up to 3 s for the lock.
const LOCK_MAX_RETRIES = 5;

export class SecretsStore {
  private readonly file: string;

  // `storage` is supplied by the host so this module never imports Electron.
  constructor(userDataDir: string, private readonly storage: SecretStorage) {
    this.file = path.join(userDataDir, FILE);
  }

  private get crypto(): SecretStorage {
    return this.storage;
  }

  /** Throws a user-showable message without a keychain; there is no plaintext fallback. */
  async assertAvailable(): Promise<void> {
    if (!await this.crypto.isEncryptionAvailable()) throw keychainError(this.unavailableMessage());
  }

  /** What to tell a person after the keychain answered "no". */
  unavailableMessage(): string {
    return this.crypto.unavailableReason?.() ?? SECRET_STORAGE_UNAVAILABLE_MESSAGE;
  }

  // Only a missing file means "no keys". A read error throws (keys must not look deleted), and a
  // damaged file is copied aside before the next save rebuilds it.
  private read(): Record<string, string> {
    return readStoreFile(this.file) ?? {};
  }

  // get() runs on every cloud model turn, so it must not block the main thread.
  private async readAsync(): Promise<Record<string, string>> {
    return await readStoreFileAsync(this.file) ?? {};
  }

  /** Locked read-modify-write; THROWS on contention, or a typed key would read "saved" and vanish.
   *  opts.maxRetries is TEST-ONLY. */
  private async mutate(
    mutateFn: (cur: Record<string, string>) => Record<string, string>,
    opts?: { maxRetries?: number }
  ): Promise<void> {
    // At least 1, so the lock is always tried.
    const maxRetries = Math.max(1, opts?.maxRetries ?? LOCK_MAX_RETRIES);
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      const ok = await mutateFileUnderLock(this.file, (onDisk) =>
        JSON.stringify(mutateFn(parseStoreText(this.file, onDisk) ?? {}), null, 2)
      );
      if (ok) return;
    }
    // Wording covers both set() and delete().
    throw new Error(
      "Could not update saved API keys — another YouCoded process is holding the store's lock. Try again in a moment."
    );
  }

  /** Returns the secretRef; pass existingRef to replace in place so pointers stay valid. */
  async set(
    plaintext: string,
    existingRef?: string,
    opts?: { maxRetries?: number }
  ): Promise<string> {
    await this.assertAvailable();
    const ref = existingRef ?? ulid();
    // Encrypt BEFORE the lock, so only ciphertext reaches the file write.
    const blob = (await this.crypto.encryptString(plaintext)).toString('base64');
    await this.mutate((cur) => ({ ...cur, [ref]: blob }), opts);
    return ref;
  }

  /** Only a missing ref is null; failed reads leave ciphertext intact for retry. */
  async get(ref: string): Promise<string | null> {
    const entries = await this.readAsync();
    if (!Object.prototype.hasOwnProperty.call(entries, ref)) return null;
    await this.assertAvailable();
    try {
      const blob = entries[ref];
      if (typeof blob !== 'string' || !blob) throw new Error('Invalid encrypted entry');
      // Await inside the catch boundary: helper errors are asynchronous.
      return await this.crypto.decryptString(Buffer.from(blob, 'base64'));
    } catch (error) {
      // Already classified by the helper; do not raise another wallet prompt.
      if (error instanceof KeychainHelperError) {
        throw keychainError(error.code === 'unavailable' ? SECRET_STORAGE_UNAVAILABLE_MESSAGE : SECRET_DECRYPTION_FAILED_MESSAGE);
      }
      if (error instanceof KeychainTransportError) throw error;
      // Availability can change during decrypt. Never turn a temporary failure
      // into "not signed in", nor leak crypto errors containing secret data.
      await this.assertAvailable();
      throw keychainError(SECRET_DECRYPTION_FAILED_MESSAGE);
    }
  }

  async delete(ref: string, opts?: { maxRetries?: number }): Promise<void> {
    await this.mutate((cur) => {
      const next = { ...cur };
      delete next[ref];
      return next;
    }, opts);
  }

  /** Cheap presence check for UI ("key saved" badge) — never decrypts. */
  has(ref: string | undefined): boolean {
    if (!ref) return false;
    try { return !!this.read()[ref]; }
    catch (e) { if (e instanceof StoreShapeError) return false; throw e; }
  }
}
