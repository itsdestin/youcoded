/**
 * chatsearch ON-DISK FORMAT, pure. The CLI that reads these files lives in wecoded-marketplace and cannot import
 * this, so any change is breaking: bump the version.
 */

import type { IndexTurn } from './index-core';

export const CHATSEARCH_FORMAT_VERSION = 1;

/** Per-conversation stats derived from the turns index. */
export interface ConversationStats {
  sizeBytes: number;
  turnCount: number;
  firstTurnTs: string;
  lastTurnTs: string;
}

/** One conversation's denormalized metadata. The CLI needs NO store knowledge. */
export interface ChatsearchMetaEntry extends ConversationStats {
  id: string;
  provider: string;
  projectName: string;
  originalPath: string;
  /** '' when untitled — placeholders ('Untitled', 'New Session') normalize to ''. */
  title: string;
  lastActive: string;
  createdAt: string;
  /** Resolved from the flag map, never raw FlagState. */
  complete: boolean;
  priority: boolean;
  /** Tag LABELS resolved through the registry — never raw `tag:<id>` keys. */
  tags: string[];
  note: string;
  /** Absolute local path, so `show --turns` never derives a slug. */
  transcriptPath: string;
  /** True when the transcript is gone. The row is KEPT. */
  tombstone: boolean;
}

export interface ChatsearchMetaFile {
  v: number;
  provider: string;
  refreshedAt: string;
  /** Conversation store this index mirrors. The CLI stamps it into outbox requests so an app with a different store
   *  leaves them alone. A dev instance has the SAME root: only the isDevInstance gate in outbox-drain.ts stops it. */
  storeRoot: string;
  conversations: Record<string, ChatsearchMetaEntry>;
}

/** Incremental-refresh bookkeeping, one entry per conversation. */
export interface TurnsStateFile {
  v: number;
  provider: string;
  /** Turns-file size at the last state write, to truncate the tail a crash left. Undefined = unknown: never truncate. */
  turnsBytes?: number;
  conversations: Record<string, {
    /** Byte offset consumed so far. */
    offset: number;
    /** Transcript size at that point — a smaller size means it was rewritten. */
    size: number;
    turnCount: number;
    firstTurnTs: string;
    lastTurnTs: string;
  }>;
}

/**
 * One turn as a single physical line. Keys are short because this file is the
 * bulk of the index and the CLI greps it.
 */
export function encodeTurnLine(t: IndexTurn): string {
  // JSON.stringify escapes newlines, so one turn is always exactly one line.
  return JSON.stringify({ c: t.conversationId, t: t.turn, ts: t.ts, x: t.text });
}

/** Inverse of encodeTurnLine. Returns null for anything malformed — never throws. */
export function decodeTurnLine(line: string): IndexTurn | null {
  if (!line.trim()) return null;
  let raw: unknown;
  try { raw = JSON.parse(line); } catch { return null; }
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.c !== 'string' || typeof o.t !== 'number') return null;
  if (typeof o.ts !== 'string' || typeof o.x !== 'string') return null;
  return { conversationId: o.c, turn: o.t, ts: o.ts, text: o.x };
}
