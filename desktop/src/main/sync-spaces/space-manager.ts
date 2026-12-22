// desktop/src/main/sync-spaces/space-manager.ts
// Sync enable/disable state + per-space GitHub remote provisioning.
// State lives at ~/.claude/toolkit-state/sync-spaces.json.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash } from 'crypto';
import { getGithubClient, GITHUB_AUTH_ERROR_CODE, type GithubClient } from '../github-client';
import type { SyncSpace } from './types';
import { atomicWrite } from '../atomic-write';

/** The one client method provisioning needs — injectable for tests. */
type RepoCreator = Pick<GithubClient, 'createPrivateRepo'>;

export function repoNameForSpace(space: SyncSpace): string {
  if (space.kind === 'personal') return 'youcoded-sync-personal';
  const raw = space.id.replace(/^project:/, '');
  const name = raw.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  // The repo name IS the sync identity. The slug alone is neither unique ('My App' and
  // 'My-App' would cross-sync) nor total (non-Latin names slug to ''), so hash the
  // LOWERCASED id: same folder name → same repo on every device. Do not simplify.
  const short = createHash('sha1').update(raw.toLowerCase()).digest('hex').slice(0, 8);
  return `youcoded-sync-project-${name || 'x'}-${short}`;
}

/** Creates a private repo and returns its clone URL. An ALREADY-EXISTING repo is success:
 *  provisioned URLs are recorded per device, so a second device re-runs this. Errors are
 *  plain-language and coded. */
export async function provisionGithubRemote(repoName: string, client: RepoCreator | null = getGithubClient()): Promise<string> {
  if (!client) {
    // main.ts registers the client first; this is a wiring bug.
    const e: any = new Error('Not connected to GitHub — connect your GitHub account in the Sync settings');
    e.syncErrorCode = GITHUB_AUTH_ERROR_CODE;
    throw e;
  }
  return client.createPrivateRepo(repoName);
}

interface SpaceManagerOpts {
  stateFile?: string; // injectable for tests
  provisionRemote?: (repoName: string) => Promise<string>;
}

interface SpacesState {
  enabled: boolean;
  remotes: Record<string, string>; // spaceId -> clone URL
  // spaceId -> ms epoch of the last completed sync with a real remote. Gates the panel's
  // green state; absent = never synced.
  lastSync?: Record<string, number>;
}

/** A read older than this kicks a background re-read. */
const REFRESH_AFTER_MS = 5_000;

/** Changes not yet on disk, as "set these fields": stays small behind a failing write and is
 *  safe to re-apply. */
interface Patch {
  enabled?: boolean;
  remotes: Record<string, string>;
  lastSync: Record<string, number>;
}

function emptyPatch(): Patch { return { remotes: {}, lastSync: {} }; }

function isEmptyPatch(p: Patch): boolean {
  return p.enabled === undefined && !Object.keys(p.remotes).length && !Object.keys(p.lastSync).length;
}

/** `later` wins field by field. */
function mergePatch(earlier: Patch, later: Patch): Patch {
  return {
    enabled: later.enabled ?? earlier.enabled,
    remotes: { ...earlier.remotes, ...later.remotes },
    lastSync: { ...earlier.lastSync, ...later.lastSync },
  };
}

function applyPatch(s: SpacesState, p: Patch): SpacesState {
  const out: SpacesState = { ...s, remotes: { ...s.remotes, ...p.remotes } };
  if (p.enabled !== undefined) out.enabled = p.enabled;
  if (Object.keys(p.lastSync).length) out.lastSync = { ...s.lastSync, ...p.lastSync };
  return out;
}

function defaults(): SpacesState { return { enabled: false, remotes: {} }; }

// A corrupt state file degrades to defaults and self-heals via ensureRemote.
function parseState(raw: string): SpacesState {
  try { return { ...defaults(), ...JSON.parse(raw) }; } catch { return defaults(); }
}

// This file must not be read or written synchronously on the main thread per sync. Reads come
// from memory (loaded once, refreshed in the background); ONE async writer re-reads, applies
// queued changes and writes atomically. Reads and setters stay synchronous: callers don't await,
// and a read after a write must see it.
export class SpaceManager {
  private stateFile: string;
  private provisionRemote: (repoName: string) => Promise<string>;
  /** The in-memory copy every read is served from; null until first use. */
  private cache: SpacesState | null = null;
  private loadedAt = 0;
  /** Changes applied to `cache` but not yet on disk. */
  private pending: Patch = emptyPatch();
  /** The running writer, if any — at most one per manager. */
  private flushing: Promise<void> | null = null;
  /** Why the last write failed; cleared by the next successful write. */
  private lastWriteError: unknown = null;
  /** Bumped on every change, so a background re-read that raced a change is
   *  dropped instead of overwriting it. */
  private generation = 0;
  private refreshing = false;

  constructor(opts: SpaceManagerOpts = {}) {
    this.stateFile = opts.stateFile ?? path.join(os.homedir(), '.claude', 'toolkit-state', 'sync-spaces.json');
    this.provisionRemote = opts.provisionRemote ?? provisionGithubRemote;
  }

  /** The first read: synchronous, since service.ts asks isEnabled() right away. */
  private loadInitial(): SpacesState {
    let raw: string;
    try { raw = fs.readFileSync(this.stateFile, 'utf8'); } catch { return defaults(); }
    return parseState(raw);
  }

  private state(): SpacesState {
    if (!this.cache) { this.cache = this.loadInitial(); this.loadedAt = Date.now(); }
    else this.maybeRefresh();
    return this.cache;
  }

  /** The dev instance and built app share ~/.claude, so re-read a stale cache in the
   *  background. */
  private maybeRefresh(): void {
    if (this.refreshing || this.flushing || !isEmptyPatch(this.pending)) return;
    if (Date.now() - this.loadedAt < REFRESH_AFTER_MS) return;
    this.refreshing = true;
    const gen = this.generation;
    void this.readDisk().then((disk) => {
      // A change made meanwhile is newer.
      if (gen === this.generation && !this.flushing && isEmptyPatch(this.pending)) {
        this.cache = disk;
        this.loadedAt = Date.now();
      }
    }, () => { /* WHY: read failed transiently — keep the cache we have */ })
      .finally(() => { this.refreshing = false; });
  }

  private async readDisk(): Promise<SpacesState> {
    let raw: string;
    try { raw = await fs.promises.readFile(this.stateFile, 'utf8'); } catch (e) {
      // Only a missing file means new install. A transient failure (EBUSY/EACCES/EIO) read as
      // empty would write defaults over real state and turn sync off.
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return defaults();
      throw e;
    }
    return parseState(raw);
  }

  private async writeDisk(s: SpacesState): Promise<void> {
    await atomicWrite(this.stateFile, JSON.stringify(s, null, 2));
  }

  /** Apply a change now (reads see it at once) and queue it for disk. */
  private mutate(change: Partial<Patch>): void {
    const p: Patch = { ...emptyPatch(), ...change };
    this.cache = applyPatch(this.state(), p);
    this.generation++;
    this.pending = mergePatch(this.pending, p);
    if (!this.flushing) this.flushing = this.runFlush();
  }

  /** The single writer: applies queued changes over a FRESH read (another process's fields
   *  survive). A failed write puts them back under newer ones for a retry. */
  private async runFlush(): Promise<void> {
    try {
      while (!isEmptyPatch(this.pending)) {
        const batch = this.pending;
        this.pending = emptyPatch();
        try {
          const written = applyPatch(await this.readDisk(), batch);
          await this.writeDisk(written);
          this.lastWriteError = null;
          // Disk plus anything queued while writing.
          this.cache = applyPatch(written, this.pending);
          this.loadedAt = Date.now();
        } catch (e) {
          this.pending = mergePatch(batch, this.pending);
          this.lastWriteError = e;
          return;
        }
      }
    } finally {
      this.flushing = null;
    }
  }

  /** Resolves once every change made so far is on disk; rejects with the write
   *  error if it could not be written. For shutdown, tests, and ensureRemote. */
  async flush(): Promise<void> {
    while (this.flushing || !isEmptyPatch(this.pending)) {
      if (!this.flushing) this.flushing = this.runFlush(); // retry after an earlier failure
      await this.flushing;
      if (!isEmptyPatch(this.pending) && this.lastWriteError) throw this.lastWriteError;
    }
  }

  isEnabled(): boolean { return this.state().enabled; }
  /** ms epoch of this space's last completed real sync on THIS device, or null
   *  if it has never synced. Survives restarts (unlike recentEvents). */
  lastSyncFor(spaceId: string): number | null { return this.state().lastSync?.[spaceId] ?? null; }
  recordSyncSuccess(spaceId: string, at: number): void {
    this.mutate({ lastSync: { [spaceId]: at } });
  }
  setEnabled(v: boolean): void { this.mutate({ enabled: v }); }
  remoteFor(spaceId: string): string | null { return this.state().remotes[spaceId] ?? null; }
  recordRemote(spaceId: string, url: string): void {
    this.mutate({ remotes: { [spaceId]: url } });
  }

  /** Idempotent: returns the recorded remote or provisions + records one. */
  async ensureRemote(space: SyncSpace): Promise<string> {
    const existing = this.remoteFor(space.id);
    if (existing) return existing;
    const url = await this.provisionRemote(repoNameForSpace(space));
    this.recordRemote(space.id, url);
    // Await so a failed write is visible to the caller.
    await this.flush();
    return url;
  }
}
