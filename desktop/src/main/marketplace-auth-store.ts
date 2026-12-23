// The marketplace token stays in the main process: never sent to the renderer, never logged.

import fs from 'fs';
import path from 'path';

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
    this.loaded = true;
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      this.data = JSON.parse(raw);
    } catch {
      // Missing or corrupt: start empty.
      this.data = {};
    }
  }

  private save(): void {
    const dir = path.dirname(this.filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    // pid-suffixed: two processes must not share a temp file.
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    // 0o600: holds a bearer token. rename keeps the mode.
    fs.writeFileSync(tmp, JSON.stringify(this.data), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }

  get<T>(key: string): T | undefined {
    this.load();
    return this.data[key] as T | undefined;
  }

  set<T>(key: string, value: T): void {
    this.load();
    this.data[key] = value;
    this.save();
  }

  delete(key: string): void {
    this.load();
    delete this.data[key];
    this.save();
  }

  clearAll(): void {
    this.load();
    this.data = {};
    this.save();
  }
}

export function createAuthStore(userDataPath: string): MarketplaceAuthStore {
  const filePath = path.join(userDataPath, 'marketplace-auth.json');
  return new MarketplaceAuthStore(new FsStoreBacking(filePath));
}
