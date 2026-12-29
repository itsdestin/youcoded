// Per-project sync state derived from syncSpaces.status(). Also ships to the Android WebView: no fs/path.

import { copyWords, watchWords } from './mesh/mesh-words';
import { reachNow } from './mesh/reach';

export interface SyncStatusData {
  /** The computer's home folder: never synced. */
  home?: string;
  enabled: boolean;
  /** The person's devices keep projects in step themselves. Older hosts don't send it. */
  devicesSync?: boolean;
  /** No other device is in this one's list, so nothing the devices keep in step goes anywhere. */
  alone?: boolean;
  /** Folders shared with other devices whose saves keep failing here. Older hosts don't send it. */
  failing?: Array<{ folder: string; why: string }>;
  /** Projects waiting for a device that is off. Older hosts don't send it. */
  waiting?: Array<{ folder: string; device: string }>;
  /** In step, except devices that are off and get the latest (held for them) when they are back. */
  stillMissing?: Array<{ folder: string; devices: string[] }>;
  /** Files and folders of this device that are not syncing, per project. */
  notSyncing?: Array<{ folder: string; files: Array<{ path: string; why: string }> }>;
  // `displayName`/`state` come from the cross-device project registry. `remote` null = no repo yet for this device;
  // `lastSyncAt` = last completed real sync (null = never). Optional for payloads from an older host.
  spaces: Array<{
    id: string; root: string; displayName?: string;
    // null/absent means "no description set".
    description?: string | null; state?: 'active' | 'stopped';
    kind?: 'project' | 'personal'; remote?: string | null; lastSyncAt?: number | null;
  }>;
  // Last 50 engine events; `at` may be missing from older hosts. Match errors on `errorCode`, never the message.
  // `contacted: false` is an offline cycle and must not read as "synced".
  recentEvents: Array<{ type: string; spaceId: string; at?: number; message?: string; errorCode?: string; contacted?: boolean }>;
  // Files over the sync size limit, per space. Older hosts don't send it.
  oversize?: Array<{ spaceId: string; files: string[] }>;
  /** Projects removed from every device; githubUrl null when the account is unknown. Older hosts don't send it. */
  removed?: Array<{ name: string; displayName: string; githubUrl: string | null }>;
  /** Projects kept in step between the person's own devices; not in `spaces`, which are GitHub's. Older hosts don't send it. */
  mesh?: Array<{ id: string; kind: 'project'; root: string; displayName?: string; description?: string | null; state?: 'active' | 'stopped'; mesh: true }>;
  oversizeLimitMb?: number;
}

export interface SyncDot { color: 'green' | 'red' | 'gray'; label: string; /** the home folder: the label is a fact, with nothing to press */ home?: true }

const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

export function findSpaceFor(folderPath: string, status: SyncStatusData | null): SyncStatusData['spaces'][number] | null {
  if (!status) return null;
  const at = (s: { root: string }): boolean => norm(s.root) === norm(folderPath);
  return status.spaces.find(at) ?? status.mesh?.find(at) ?? null;
}

function latestEventFor(spaceId: string, status: SyncStatusData) {
  for (let i = status.recentEvents.length - 1; i >= 0; i--) {
    const e = status.recentEvents[i];
    // Skip 'notice' events: they have a real space id but are not a sync status, and would mask 'synced'.
    if (e.spaceId === spaceId && e.type !== 'notice') return e;
  }
  return null;
}

/** The device a project waits for; '' when nothing may be said about it (no network: main may not have noticed yet), null when it waits for none. */
export const waitingOn = (folderPath: string, status: SyncStatusData | null): string | null => {
  if (status?.alone && status.mesh?.some((m) => norm(m.root) === norm(folderPath))) return null;
  const device = status?.waiting?.find((w) => norm(w.folder) === norm(folderPath))?.device ?? null;
  return device && reachNow() === 'offline' ? '' : device;
};

/** The sentence inside a waiting project's box; '' when there is none to give. */
/** The line in a "Synced" project's box naming who does not have the latest yet; null when everyone does. */
export const stillMissingSentence = (folderPath: string, status: SyncStatusData | null): string | null => {
  const devices = status?.stillMissing?.find((m) => norm(m.folder) === norm(folderPath))?.devices;
  return devices?.length ? copyWords.stillMissing(devices) : null;
};
/** The lines in a project's box for what is not syncing, by name; a long list ends with how many more there are. */
export const notSyncedLines = (folderPath: string, status: SyncStatusData | null): string[] => {
  const words: Partial<Record<string, (name: string) => string>> = copyWords.notSynced;
  // WHY some reasons are left out: a name another kind of computer cannot save has its own warning on the project, and a reason with no sentence is never guessed
  const files = (status?.notSyncing?.find((n) => norm(n.folder) === norm(folderPath))?.files ?? []).filter((f) => words[f.why]);
  const lines = files.slice(0, 3).map((f) => words[f.why]!(f.path));
  return files.length > 3 ? [...lines, copyWords.notSyncedMore(files.length - 3)] : lines;
};
export const waitingSentence = (device: string): string => device ? copyWords.waitingDetail(device) : reachNow() === 'offline' ? watchWords.offlineHere : '';

export const failingSave = (folderPath: string, status: SyncStatusData | null) => status?.failing?.find((f) => norm(f.folder) === norm(folderPath)) ?? null;

/** The words for a project no other device has. */
export const ONLY_HERE = 'Only on this device';

export function syncDotFor(folderPath: string, status: SyncStatusData | null): SyncDot | null {
  if (!status) return null; // status() rejected (e.g. Android): no dot
  if (status.home && norm(folderPath) === norm(status.home)) return { color: 'gray', label: ONLY_HERE, home: true }; // never synced: the chip says so and offers nothing
  const space = findSpaceFor(folderPath, status);
  // first: a shared project need not be in GitHub sync at all, and a failing save outranks what that says
  if (failingSave(folderPath, status)) return { color: 'red', label: "Sync isn't working — open Manage projects" };
  if (!space) return { color: 'gray', label: ONLY_HERE };
  // a fact with nothing to press, like the home folder: there is nobody to sync with or to stop
  if ('mesh' in space && status.alone) return { color: 'gray', label: ONLY_HERE, home: true };
  // WHY not "only here": Stop syncing leaves a copy on every device that had the project
  if (space.state === 'stopped') return { color: 'gray', label: 'Sync paused' };
  const off = waitingOn(folderPath, status);
  if (off !== null) return { color: 'gray', label: off ? copyWords.waiting(off) : 'Waiting' };
  // WHY before anything about GitHub sync: these travel between the devices without it
  if ('mesh' in space) return { color: 'green', label: 'Syncs across your devices' };
  // not switched on for the devices, whatever online backup it has
  if (status.devicesSync) return { color: 'gray', label: ONLY_HERE };
  // with Sync off, a project that never had an online copy is only here; one that did may be on other devices
  if (!status.enabled && space.remote === null) return { color: 'gray', label: ONLY_HERE };
  if (!status.enabled) return { color: 'gray', label: 'Sync is turned off — will sync once you enable Sync in Settings' };
  const last = latestEventFor(space.id, status);
  if (last?.type === 'error') return { color: 'red', label: "Sync isn't working — open Manage projects" };
  return { color: 'green', label: 'Syncs across your devices' };
}

/** A row's sync status as a named pill (a bare dot says nothing on a phone). `detail` is the tooltip sentence. */
interface SyncPill { tone: 'ok' | 'danger' | 'neutral'; short: string; detail: string }

export function syncPillFor(folderPath: string, status: SyncStatusData | null): SyncPill | null {
  const dot = syncDotFor(folderPath, status);
  if (!dot) return null;
  if (dot.color === 'green') return { tone: 'ok', short: 'Synced', detail: dot.label };
  if (dot.color === 'red') return { tone: 'danger', short: 'Sync problem', detail: dot.label };
  const off = waitingOn(folderPath, status);
  if (off !== null && dot.label === (off ? copyWords.waiting(off) : 'Waiting')) return { tone: 'neutral', short: 'Waiting', detail: waitingSentence(off) };
  if (dot.label === ONLY_HERE) return { tone: 'neutral', short: ONLY_HERE, detail: dot.label };
  if (findSpaceFor(folderPath, status)?.state === 'stopped') return { tone: 'neutral', short: 'Sync paused', detail: dot.label };
  return { tone: 'neutral', short: 'Sync off', detail: dot.label };
}

/**
 * The latest 'error' not superseded by a later 'synced' for the SAME space. `recentEvents` is never cleared, so
 * "newest error wins" would pin a passing failure on screen.
 */
export function latestUnresolvedError(
  status: SyncStatusData | null,
): SyncStatusData['recentEvents'][number] | null {
  if (!status) return null;
  const events = status.recentEvents;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e.type !== 'error') continue;
    let superseded = false;
    for (let j = i + 1; j < events.length; j++) {
      if (events[j].type === 'synced' && events[j].spaceId === e.spaceId) { superseded = true; break; }
    }
    if (!superseded) return e;
  }
  return null;
}

/** 'hydrating' is the first-sync download; 'setup' covers enable() and repo creation. */
export type SyncBoxState = 'setup' | 'off' | 'waiting-github' | 'error' | 'hydrating' | 'syncing' | 'synced';

/**
 * Sync box header state. Green needs evidence: every active space has a remote, and Personal has completed a sync.
 * Only Personal, because a new empty project does not sync until its first change.
 */
export function deriveSyncBoxState(i: {
  pendingEnable: boolean;
  enabled: boolean;
  hasError: boolean;
  githubUnauthed: boolean;
  spaces: SyncStatusData['spaces'];
  syncing: boolean;
}): SyncBoxState {
  if (!i.enabled) {
    if (i.pendingEnable) return 'setup';
    return i.hasError && i.githubUnauthed ? 'waiting-github' : 'off';
  }
  // A running retry outranks the old error, which stays unresolved until a sync succeeds.
  if (i.hasError && !i.syncing) return 'error';
  const active = i.spaces.filter((s) => s.state !== 'stopped');
  if (active.length === 0 || !active.every((s) => !!s.remote)) return 'setup';
  const personal = active.find((s) => s.kind === 'personal');
  if (personal && personal.lastSyncAt == null) return 'hydrating';
  if (i.syncing) return 'syncing';
  return 'synced';
}

/** "just now" / "N minutes ago" / "N hours ago" / null. */
export function lastSyncedLabel(spaceId: string, status: SyncStatusData | null, now: number = Date.now()): string | null {
  if (!status) return null;
  let latest: number | null = null;
  for (const e of status.recentEvents) {
    // An offline cycle still emits 'synced'; it must not count.
    if (e.spaceId === spaceId && e.type === 'synced' && typeof e.at === 'number' && e.contacted !== false) {
      if (latest === null || e.at > latest) latest = e.at;
    }
  }
  if (latest === null) return null;
  const mins = Math.floor((now - latest) / 60_000);
  if (mins < 1) return 'just now';
  if (mins === 1) return '1 minute ago';
  if (mins < 60) return `${mins} minutes ago`;
  const hours = Math.floor(mins / 60);
  return hours === 1 ? '1 hour ago' : `${hours} hours ago`;
}

/**
 * Warning about files too big to sync, so they are not skipped silently. The limit comes from the host so the copy
 * matches what is enforced.
 */
export function oversizeNotice(status: SyncStatusData | null): { header: string; body: string } | null {
  const files = (status?.oversize ?? []).flatMap((o) => o.files);
  const n = files.length;
  if (n === 0) return null;
  const allConversations = files.every((f) => f.replace(/\\/g, '/').startsWith('Conversations/'));
  const one = n === 1;
  const noun = allConversations ? (one ? 'conversation' : 'conversations') : (one ? 'file' : 'files');
  const limit = status?.oversizeLimitMb ? ` ${status.oversizeLimitMb} MB` : '';
  return {
    header: `${n} ${noun} too big to sync`,
    body: `${one ? 'It is' : 'They are'} over the${limit} sync size limit, so your other devices won't get new changes. `
      + `${one ? 'It stays' : 'They stay'} safe on this device.`,
  };
}
