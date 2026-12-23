/** Complete index IO cycle. Production calls this only inside index-worker. */
import fs from 'node:fs';
import type { ConversationRecord } from '../conversations/store-core';
import { containedTranscriptPath } from '../conversations/transcript-path';
import { laneMatches } from '../conversations/lane-guards';
import { buildMetaFile } from './meta-builder';
import { acquireBuildLock, chatsearchDir, metaPath, refreshTurns } from './index-store';
import { atomicWrite } from '../atomic-write';

interface LaneInput {
  provider: string;
  lane: 'claude' | 'native' | 'antigravity';
  records: ConversationRecord[];
  resolveTranscriptPath: (rec: ConversationRecord) => string;
}
interface RefreshInput {
  homeRoot: string;
  lanes: LaneInput[];
  tagLabels: Map<string, string>;
  storeRoot: string;
}

// lstat, never stat: agrees with index-store's never-follow-symlinks gate.
export function fileExistsOnDisk(p: string): boolean {
  try { return fs.lstatSync(p).size >= 0; } catch { return false; }
}

export function resolveTranscriptPathTwoStep(rec: ConversationRecord, localPath: string, storeRoot: string): string {
  // Local first: the active file grows before the synced mirror. An empty originalPath proves nothing.
  if (rec.originalPath && fileExistsOnDisk(localPath)) return localPath;
  const spacePath = containedTranscriptPath(storeRoot, rec.transcriptRef);
  if (spacePath && fileExistsOnDisk(spacePath)) return spacePath;
  return spacePath ?? localPath;
}

function hasNonEmptyMeta(metaFile: string): boolean {
  try {
    const parsed = JSON.parse(fs.readFileSync(metaFile, 'utf8')) as { conversations?: Record<string, unknown> };
    return !!parsed?.conversations && Object.keys(parsed.conversations).length > 0;
  } catch { return false; }
}

export async function refreshChatsearchIndex(input: RefreshInput): Promise<boolean> {
  const dir = chatsearchDir(input.homeRoot);
  const release = await acquireBuildLock(dir);
  if (!release) return false;
  // One lock for both lanes (not reentrant). A terminated worker is left to stale-lock recovery.
  try {
    for (const lane of input.lanes) {
      // Same filter for both passes: no orphan turns.
      const conversations = lane.records
        .filter((r) => !!r.transcriptRef && laneMatches(lane.provider, r.transcriptRef))
        .map((r) => ({ id: r.id, transcriptPath: lane.resolveTranscriptPath(r) }));
      const stats = await refreshTurns({ dir, provider: lane.provider, lane: lane.lane, conversations });
      await refreshTurns({ dir, provider: lane.provider, lane: lane.lane, conversations, replies: true });
      const meta = buildMetaFile({
        provider: lane.provider, records: lane.records, refreshedAt: new Date().toISOString(),
        tagLabels: input.tagLabels, stats, resolveTranscriptPath: lane.resolveTranscriptPath,
        transcriptExists: fileExistsOnDisk, storeRoot: input.storeRoot,
      });
      // Never replace nonempty metadata with empty: list() cannot tell an empty store from an unmounted one.
      const target = metaPath(dir, lane.provider);
      if (Object.keys(meta.conversations).length === 0 && hasNonEmptyMeta(target)) continue;
      await atomicWrite(target, JSON.stringify(meta, null, 2));
    }
    return true;
  } finally { release(); }
}
