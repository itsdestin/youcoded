/**
 * chatsearch metadata snapshot, pure. Everything the CLI would need the store for is resolved here: tag labels,
 * flags, absolute transcript path.
 */

import type { ConversationRecord } from '../conversations/store-core';
import { laneMatches } from '../conversations/lane-guards';
import {
  CHATSEARCH_FORMAT_VERSION,
  type ChatsearchMetaEntry,
  type ChatsearchMetaFile,
  type ConversationStats,
} from './index-format';

export interface BuildMetaInput {
  provider: string;
  records: ConversationRecord[];
  refreshedAt: string;
  /** tag id -> label, from the tag registry's list(). Empty map when unavailable. */
  tagLabels: Map<string, string>;
  /** conversation id -> stats, from the turns state file. */
  stats: Map<string, ConversationStats>;
  resolveTranscriptPath: (rec: ConversationRecord) => string;
  transcriptExists: (absPath: string) => boolean;
  storeRoot: string;
}

const EMPTY_STATS: ConversationStats = {
  sizeBytes: 0, turnCount: 0, firstTurnTs: '', lastTurnTs: '',
};

/** 'Untitled' and 'New Session' are placeholders, not titles (store-core's rule). */
function realTitle(title: string): string {
  const t = (title || '').trim();
  return t === 'Untitled' || t === 'New Session' ? '' : t;
}

export function buildMetaFile(input: BuildMetaInput): ChatsearchMetaFile {
  const conversations: Record<string, ChatsearchMetaEntry> = {};

  for (const rec of input.records) {
    // Metadata-only seed with no ref: skip rather than derive a slug.
    if (!rec.transcriptRef) continue;
    // Never cross-materialize.
    if (!laneMatches(input.provider, rec.transcriptRef)) continue;

    const flags = rec.flags || {};
    const tags: string[] = [];
    for (const [key, state] of Object.entries(flags)) {
      if (!state?.value) continue;
      if (!key.startsWith('tag:')) continue;
      const label = input.tagLabels.get(key.slice(4));
      // Deleted tag or unavailable registry: omit, never leak a raw id.
      if (label) tags.push(label);
    }
    tags.sort();

    const transcriptPath = input.resolveTranscriptPath(rec);

    conversations[rec.id] = {
      ...(input.stats.get(rec.id) ?? EMPTY_STATS),
      id: rec.id,
      provider: input.provider,
      projectName: rec.projectName,
      originalPath: rec.originalPath,
      title: realTitle(rec.title),
      lastActive: rec.lastActive,
      createdAt: rec.createdAt,
      complete: !!flags.complete?.value,
      priority: !!flags.priority?.value,
      tags,
      note: rec.note || '',
      transcriptPath,
      // Tombstone, never prune.
      tombstone: !input.transcriptExists(transcriptPath),
    };
  }

  return {
    v: CHATSEARCH_FORMAT_VERSION,
    provider: input.provider,
    refreshedAt: input.refreshedAt,
    storeRoot: input.storeRoot,
    conversations,
  };
}
