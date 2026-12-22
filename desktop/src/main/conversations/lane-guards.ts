/**
 * Shared guards for anything that cold-scans a transcript lane.
 * - Symlinks: an older sync linked conversations into the home-dir project slug; following them
 *   would tag each one with the home basename.
 * - Lane: a record's transcriptRef must live under its own provider's lane, or a native record
 *   could be materialized through the claude lane.
 */

/** Junk threshold: below this a transcript is startup noise, not a conversation. */
export const MIN_TRANSCRIPT_BYTES = 500;

export type TranscriptSkipReason = 'symlink' | 'too-small';

/** fs.Stats satisfies this. */
export interface StatLike {
  isSymbolicLink(): boolean;
  size: number;
}

/**
 * Why a transcript entry must be skipped, or null to process it.
 * `minBytes` defaults to 0: NativeHome.listSessionFiles must not start dropping small sessions.
 * Pass an lstat result, never stat, which follows the symlink.
 */
export function transcriptSkipReason(
  st: StatLike,
  minBytes: number = 0
): TranscriptSkipReason | null {
  if (st.isSymbolicLink()) return 'symlink';
  if (st.size < minBytes) return 'too-small';
  return null;
}

/**
 * Does this record's transcriptRef live under its own provider's lane? An empty ref
 * (metadata-only seed) fails; the slash stops 'native' matching 'native-other/'.
 */
export function laneMatches(provider: string, transcriptRef: string): boolean {
  return transcriptRef.startsWith(`${provider}/`);
}
