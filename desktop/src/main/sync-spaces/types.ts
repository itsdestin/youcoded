// desktop/src/main/sync-spaces/types.ts
// The sync-space model. SyncTransport is the compatibility boundary for a future transport.

type SpaceKind = 'project' | 'personal';

export interface SyncSpace {
  id: string;        // 'personal' | 'project:<name>'
  kind: SpaceKind;
  root: string;      // absolute path to the space's folder on this device
}

export interface PushResult {
  pushed: boolean;          // false when nothing changed or no remote configured
  // Did this push (or its recovery pull) reach the remote? Offline is silent, so without it a
  // failed push looks like a no-op. Unreported = contacted.
  contacted?: boolean;
  commit?: string;          // HEAD sha after commit, when one was made
  oversize: string[];       // rel paths excluded for exceeding MAX_SYNC_FILE_BYTES
  // Set when a rejected push ran a recovery pull: its outcome must ride the result, or nothing
  // downstream reacts to the peer's changes.
  updated?: boolean;        // the recovery pull applied remote changes
  conflictCopies?: string[];// conflict copies the recovery pull wrote
}

/** Push-only (the GitHub BACKUP after the switch to the Mesh): upload to `branch` (`mesh-backup/<id>`), never pull, never merge, never touch `main`. */
export interface PushOnlyOptions {
  branch: string;
  /** Asked right before bytes would leave the device, on EVERY push. Throws to refuse (a public or unconfirmed repository). */
  verifyBeforePush?: (space: SyncSpace) => Promise<void>;
}

export interface PullResult {
  updated: boolean;         // true when remote changes were applied
  conflictCopies: string[]; // rel paths of conflict copies written this pull
  // The fetch reached origin (exit 0). See PushResult.contacted for why.
  contacted?: boolean;
}

export interface SpaceVersion { commit: string; date: string; message: string; }

/** Trace of one repair() run; also logged. */
export interface RepairOutcome {
  /** 1 = in-place reset, 2 = repo moved aside and re-inited. */
  tier: 1 | 2;
  /** Zero-byte objects deleted by Tier 1. */
  zeroByteObjectsDeleted: number;
  /** Tier 2 only: why Tier 1 couldn't heal. */
  tier1Failure?: string;
  /** Tier 2 only: where the broken repo was kept, if there was one. */
  backupPath?: string;
}

/** Push/pull/history. No subscribe: the engine polls and SyncHub signals. */
export interface SyncTransport {
  init(space: SyncSpace): Promise<void>;
  hasRemote(space: SyncSpace): Promise<boolean>;
  setRemote(space: SyncSpace, url: string): Promise<void>;
  push(space: SyncSpace, message: string, opts?: { pushOnly?: PushOnlyOptions }): Promise<PushResult>;
  pull(space: SyncSpace): Promise<PullResult>;
  history(space: SyncSpace, limit?: number): Promise<SpaceVersion[]>;
  // Maintenance hooks are OPTIONAL so a non-git transport can omit them.
  /** Local `git gc` every Nth sync. Never throws or rewrites history. */
  maybeGc?(space: SyncSpace): Promise<void>;
  /** Byte size of the hidden repo; 0 on error. */
  gitDirSizeBytes?(space: SyncSpace): Promise<number>;
  /** Repair a corrupt hidden repo (see GitTransport.repair). NEVER touches the user's files,
   *  only <root>/.youcoded/. */
  repair?(space: SyncSpace): Promise<RepairOutcome | void>;
  /** Folders (relative, '/'-separated) sync would never upload, .gitignore included; the
   *  engine skips watching them. null when unknown, never "nothing is ignored". */
  ignoredDirs?(space: SyncSpace): Promise<string[] | null>;
}

// `at` is stamped by service.broadcast() at emit time (ms epoch).
export type SpaceSyncEvent = (
  // `contacted` false = an offline cycle: still emitted, but must not stamp "last synced".
  | { type: 'synced'; spaceId: string; pushed: boolean; updated: boolean; contacted?: boolean }
  | { type: 'conflict'; spaceId: string; copies: string[] }
  | { type: 'oversize'; spaceId: string; files: string[] }
  // errorCode copies the error's `syncErrorCode` so the UI picks the button without matching prose.
  | { type: 'error'; spaceId: string; message: string; errorCode?: string }
  // Not an error: has a real space id but MUST NOT turn the dot red.
  | { type: 'notice'; spaceId: string; message: string }
  // spaceId 'hub' is a sentinel, so per-space scans ignore it.
  | { type: 'hub-status'; spaceId: 'hub'; status: 'connected' | 'disconnected' }
  // The set of projects on this device changed: the renderer refetches. spaceId is a sentinel,
  // so it can't mask a real space's error or synced state.
  | { type: 'projects-changed'; spaceId: 'projects' }
) & { at?: number };
