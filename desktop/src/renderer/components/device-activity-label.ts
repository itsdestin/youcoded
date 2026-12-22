// The "Your devices" row activity label, from real sync recency: lastSeen is only
// a launch-time heartbeat. Renderer-safe: also ships to the Android WebView.

// Relative time from a millisecond epoch, spelled out. The sync menu's one
// wording ladder.
export function relativeMs(ms: number, now: number = Date.now()): string {
  if (!ms || !Number.isFinite(ms)) return 'unknown';
  const seconds = Math.floor((now - ms) / 1000);
  if (seconds < 45) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}

export interface DeviceActivityInput {
  /** Is this the current machine? Its row shows a live "Syncing…" while active. */
  isSelf: boolean;
  /** A sync is in flight right now (local signal, self only). */
  syncInProgress: boolean;
  /** Epoch-ms of this device's most recent successful sync, or null if unknown
   *  (older main process with no lastSyncByDevice map, or a never-synced peer). */
  lastSyncAt: number | null;
  /** Launch-time heartbeat epoch-ms (device registry) — the graceful fallback. */
  gitLastSeen: number;
}

// < 5 min ⇒ "Synced just now"; ≥ 5 min ⇒ "Last synced {relative} ago".
const RECENT_WINDOW_MS = 5 * 60_000;

/**
 * The activity label for one device row. `lastSyncAt` is server time, so clamp
 * against a skewed local clock.
 */
export function deviceActivityLabel(input: DeviceActivityInput, now: number = Date.now()): string {
  // Self mid-sync trumps everything — it's the one live signal the row shows.
  if (input.isSelf && input.syncInProgress) return 'Syncing…';

  // No sync record (older main process, never synced): the launch-time heartbeat.
  if (input.lastSyncAt == null) return `last seen ${relativeMs(input.gitLastSeen, now)}`;

  // A future timestamp reads "just now".
  const age = Math.max(0, now - input.lastSyncAt);
  if (age < RECENT_WINDOW_MS) return 'Synced just now';
  return `Last synced ${relativeMs(input.lastSyncAt, now)}`;
}
