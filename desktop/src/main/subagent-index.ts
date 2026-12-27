/**
 * Binds subagent JSONL files to their parent Agent tool_use, one instance per session. A subagent's events
 * can reach disk before the parent line, so they are buffered. Pure; the clock is injected.
 */

const PENDING_TTL_MS = 30_000;

/** Cap on parents whose subagent file never appears. A count, not a TTL: a long parent turn must not
 *  expire its own Task before the first line lands. */
const MAX_UNMATCHED_PARENTS = 256;

interface ParentRecord {
  toolUseId: string;
  description: string;
  subagentType: string;
}

interface PendingEntry {
  description: string;
  agentType: string;
  toolUseId?: string;
  events: unknown[];
  firstSeenAt: number;
}

export interface SubagentMeta {
  description: string;
  agentType: string;
  /** Parent Agent tool_use, when .meta.json records it. Preferred over description matching. */
  toolUseId?: string;
}

export interface FlushResult {
  parentToolUseId: string;
  events: unknown[];
}

export interface SubagentIndexOptions {
  nowMs?: () => number;
  /** Replay of a whole chat: how many unmatched Agent calls are kept. */
  maxParents?: number;
}

export class SubagentIndex {
  private unmatchedParents: ParentRecord[] = [];
  private bindings = new Map<string, string>();
  private pending = new Map<string, PendingEntry>();
  private nowMs: () => number;
  private maxParents: number;

  constructor(opts: SubagentIndexOptions = {}) {
    this.nowMs = opts.nowMs ?? Date.now;
    this.maxParents = opts.maxParents ?? MAX_UNMATCHED_PARENTS;
  }

  recordParentAgentToolUse(toolUseId: string, description: string, subagentType: string): void {
    this.unmatchedParents.push({ toolUseId, description, subagentType });
    // Matching is FIFO, so drop from the front.
    if (this.unmatchedParents.length > this.maxParents) this.unmatchedParents.shift();
  }

  bindSubagent(agentId: string, meta: SubagentMeta): string | null {
    // Exact id first: description matching misses calls that omit subagent_type and can swap two same-named
    // helpers. A nested helper's parent is not queued, so it correctly binds to nothing.
    const i = meta.toolUseId
      ? this.unmatchedParents.findIndex(p => p.toolUseId === meta.toolUseId)
      : this.unmatchedParents.findIndex(
        p => p.description === meta.description
          && (p.subagentType || 'general-purpose') === meta.agentType,
      );
    if (i < 0) return null;
    // Splice so a parent cannot bind twice.
    const [parent] = this.unmatchedParents.splice(i, 1);
    this.bindings.set(agentId, parent.toolUseId);
    return parent.toolUseId;
  }

  lookup(agentId: string): string | null {
    return this.bindings.get(agentId) ?? null;
  }

  unbind(agentId: string): void {
    this.bindings.delete(agentId);
  }

  /**
   * Subagent event arrived before its parent Agent tool_use was parsed —
   * buffer it. Subsequent events for the same agentId append to the buffer.
   */
  bufferPendingEvent(agentId: string, meta: SubagentMeta, event: unknown): void {
    const existing = this.pending.get(agentId);
    if (existing) {
      existing.events.push(event);
      return;
    }
    this.pending.set(agentId, {
      description: meta.description,
      agentType: meta.agentType,
      ...(meta.toolUseId ? { toolUseId: meta.toolUseId } : {}),
      events: [event],
      firstSeenAt: this.nowMs(),
    });
  }

  /**
   * If `agentId` has buffered events and a matching parent is now available,
   * bind + flush. Caller is responsible for re-emitting the returned events
   * through the normal stamping path.
   */
  tryFlushPending(agentId: string): FlushResult | null {
    const entry = this.pending.get(agentId);
    if (!entry) return null;
    const parentToolUseId = this.bindSubagent(agentId, {
      description: entry.description,
      agentType: entry.agentType,
      toolUseId: entry.toolUseId,
    });
    // Parent Agent tool_use not yet recorded — leave buffered, caller may retry later.
    if (!parentToolUseId) return null;
    this.pending.delete(agentId);
    return { parentToolUseId, events: entry.events };
  }

  /** SubagentWatcher keeps its prune timer only while this is true. */
  hasPending(): boolean {
    return this.pending.size > 0;
  }

  /** Drop pending entries older than 30s. Caller invokes periodically. */
  pruneExpired(): void {
    const cutoff = this.nowMs() - PENDING_TTL_MS;
    for (const [agentId, entry] of this.pending) {
      if (entry.firstSeenAt < cutoff) this.pending.delete(agentId);
    }
  }
}
