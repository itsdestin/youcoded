// The marketplace token stays in the main process: never sent to the renderer, never logged.

import path from 'path';
import { atomicWriteSync } from './atomic-write';
import { log } from './logger';
import { readStoreFile } from './store-file';

export interface MarketplaceUser {
  id: string;         // github:<id>
  login: string;
  avatar_url: string;
  // Optional: older app versions wrote marketplace-auth.json without them.
  display_name?: string;
  handle?: string | null;
}

// Injected so tests can supply a plain Map.
interface Backing {
  get<T>(key: string): T | undefined;
  set<T>(key: string, value: T): void;
  delete(key: string): void;
  // One write, so signOut() is atomic.
  clearAll(): void;
}

export class MarketplaceAuthStore {
  constructor(private readonly backing: Backing) {}

  getToken(): string | null {
    return this.backing.get<string>("marketplace.token") ?? null;
  }

  getUser(): MarketplaceUser | null {
    return this.backing.get<MarketplaceUser>("marketplace.user") ?? null;
  }

  setToken(token: string): void {
    this.backing.set("marketplace.token", token);
  }

  setSession(token: string, user: MarketplaceUser): void {
    this.backing.set("marketplace.token", token);
    this.backing.set("marketplace.user", user);
  }

  signOut(): void {
    this.backing.clearAll();
  }
}

// ── fs-backed implementation (userData/marketplace-auth.json) ────────────────

class FsStoreBacking implements Backing {
  private data: Record<string, unknown> = {};
  private loaded = false;

  constructor(private readonly filePath: string) {}

  private load(): void {
    if (this.loaded) return;
    try {
      // Missing = empty; damaged = a private copy is kept first; unreadable right now = throws.
      this.data = readStoreFile<Record<string, unknown>>(this.filePath) ?? {};
      this.loaded = true;
    } catch (err) {
      // Not loaded, so the next read tries again instead of signing the person out for good.
      log('WARN', 'auth', 'could not read the saved sign-in, leaving it as it is', { error: String(err) });
    }
  }

  private loadToChange(): void {
    this.load();
    if (!this.loaded) throw new Error('The saved sign-in could not be read, so it was not changed.');
  }

  private save(): void {
    // 0o600: holds a bearer token.
    atomicWriteSync(this.filePath, JSON.stringify(this.data), { mode: 0o600 });
  }

  get<T>(key: string): T | undefined {
    this.load();
    return this.data[key] as T | undefined;
  }

  set<T>(key: string, value: T): void {
    this.loadToChange();
    this.data[key] = value;
    this.save();
  }

  delete(key: string): void {
    this.loadToChange();
    delete this.data[key];
    this.save();
  }

  clearAll(): void {
    this.data = {}; // signing out means to replace whatever is there
    this.loaded = true;
    this.save();
  }
}

export function createAuthStore(userDataPath: string): MarketplaceAuthStore {
  const filePath = path.join(userDataPath, 'marketplace-auth.json');
  return new MarketplaceAuthStore(new FsStoreBacking(filePath));
}
