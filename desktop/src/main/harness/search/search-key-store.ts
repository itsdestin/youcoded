// Search-provider API keys (Tavily, Exa). Plaintext lives ONLY in SecretsStore; this
// file persists { backend → secretRef } in ~/.youcoded/search-providers.json.

// Structural interfaces for test fakes. Every write goes through mutateJson (dev and
// built app share ~/.youcoded/).
export interface NativeHomeLike {
  readJson(rel: string): unknown | null;
  mutateJson(rel: string, mutate: (current: unknown | null) => unknown): Promise<void>;
}

// set() reuses existingRef, so rotation keeps the pointer stable.
export interface SecretsLike {
  set(plaintext: string, existingRef?: string): Promise<string>;
  get(ref: string): Promise<string | null>;
  delete(ref: string): Promise<void>;
  has(ref: string | undefined): boolean;
}

export type KeyedBackend = 'tavily' | 'exa';

const FILE = 'search-providers.json';
const LABELS: Record<KeyedBackend, string> = { tavily: 'Tavily', exa: 'Exa' };
// `backend` is typed but arrives over an untrusted IPC channel: validate before
// mutating, so junk cannot reach the syncable file.
const KEYED_BACKENDS: readonly KeyedBackend[] = ['tavily', 'exa'];
function assertKeyedBackend(backend: KeyedBackend): void {
  if (!KEYED_BACKENDS.includes(backend)) {
    throw new Error(`Unknown search provider "${String(backend)}".`);
  }
}

// The file is user-syncable and may be any shape, so read through `.providers?.`.
type SearchFile = { providers?: Partial<Record<KeyedBackend, { secretRef?: unknown }>> };

export class SearchKeyStore {
  constructor(private home: NativeHomeLike, private secrets: SecretsLike) {}

  /** Save or rotate a key: encrypt first, persist only the ref. A rare concurrent
  *  first save or failed write can orphan an unreadable local blob; harmless. */
  async setKey(backend: KeyedBackend, key: string): Promise<void> {
    assertKeyedBackend(backend);
    // Reject empty keys first, or the UI shows "key saved" for one that cannot auth.
    if (!key.trim()) throw new Error('Cannot save an empty API key.');
    const existing = await this.refFor(backend);
    // trim(): a pasted newline would break the auth header silently.
    const secretRef = await this.secrets.set(key.trim(), existing ?? undefined);
    await this.home.mutateJson(FILE, (cur) => {
      // A garbage file heals on write, keeping other backends.
      const data = (cur as SearchFile | null) ?? {};
      return { ...data, providers: { ...data.providers, [backend]: { secretRef } } };
    });
  }

  /** Decrypt the stored key for a backend, or null when none is saved. */
  async getKey(backend: KeyedBackend): Promise<string | null> {
    const ref = await this.refFor(backend);
    return ref ? this.secrets.get(ref) : null;
  }

  /** Deletes the ciphertext FIRST: a crash then leaves a harmless dangling pointer,
  *  not an unfindable blob. */
  async removeKey(backend: KeyedBackend): Promise<void> {
    assertKeyedBackend(backend);
    const ref = await this.refFor(backend);
    if (ref) await this.secrets.delete(ref);
    await this.home.mutateJson(FILE, (cur) => {
      const data = (cur as SearchFile | null) ?? {};
      const providers = { ...data.providers };
      delete providers[backend];
      return { ...data, providers };
    });
  }

  /** Always both rows, for a fixed UI list. hasKey never decrypts. */
  async list(): Promise<Array<{ id: KeyedBackend; label: string; hasKey: boolean }>> {
    const data = this.home.readJson(FILE) as SearchFile | null;
    return (Object.keys(LABELS) as KeyedBackend[]).map((id) => {
      const ref = data?.providers?.[id]?.secretRef;
      return {
        id,
        label: LABELS[id],
        hasKey: this.secrets.has(typeof ref === 'string' ? ref : undefined),
      };
    });
  }

  /** A hand-edited non-string secretRef never reaches SecretsStore. */
  private async refFor(backend: KeyedBackend): Promise<string | null> {
    const data = this.home.readJson(FILE) as SearchFile | null;
    const ref = data?.providers?.[backend]?.secretRef;
    return typeof ref === 'string' ? ref : null;
  }
}
