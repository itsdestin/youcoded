// Which transcript event uuids is the CURRENT history accepted from? The durable store turns them
// into content references, so a listed uuid promises the bytes came from that event. In-memory only,
// no message content. HarnessSession calls it at every mutation of `this.history` and nowhere else
// (request-only projections must not reach it).

// One stream attempt.
export type AttemptId = number;

// 'pruned' is only ever read (old checkpoints).
export type AcceptedHistoryTransformation =
  | { kind: 'pruned' }
  | { kind: 'summary'; summaryEventUuid: string };

// Resume starting point; without one the capture starts empty at the next revision.
export interface AcceptedHistorySeed {
  eventUuids: string[];
  revision?: number;
  transformation?: AcceptedHistoryTransformation;
}

export interface AcceptedHistoryCaptureSnapshot {
  revision: number;
  eventUuids: string[];
  transformation: AcceptedHistoryTransformation | undefined;
}

type AttemptEvent = { uuid: string; kind: 'text' | 'reasoning' };

export class AcceptedHistoryCapture {
  private _revision = 0;
  private accepted: string[] = [];
  private transformation: AcceptedHistoryTransformation | undefined;
  private pending = new Map<AttemptId, AttemptEvent[]>();
  private nextAttemptId = 1;

  // The store's fence: a checkpoint is valid only while history has not moved past its revision.
  get revision(): number { return this._revision; }

  // A whole event's worth of history; assistant deltas use recordAttemptEvent (provisional).
  recordEvent(uuid: string): void {
    this.accepted.push(uuid);
    this._revision++;
  }

  // A still-pending attempt belongs to a stream that threw: discard it. Uuids never accepted only
  // understate provenance, never overstate it.
  beginAttempt(): AttemptId {
    this.pending.clear();
    const id = this.nextAttemptId++;
    this.pending.set(id, []);
    return id;
  }

  recordAttemptEvent(attempt: AttemptId, uuid: string, kind: 'text' | 'reasoning'): void {
    this.pending.get(attempt)?.push({ uuid, kind });
  }

  // Nothing entered history, so no revision bump.
  abandonAttempt(attempt: AttemptId): void {
    this.pending.delete(attempt);
  }

  // Bumps the revision even if nothing streamed: the push is the change.
  acceptAttempt(attempt: AttemptId): void {
    this.commit(attempt, () => true);
  }

  // Reasoning is never accepted: an incomplete block is never committed.
  acceptAttemptText(attempt: AttemptId): void {
    this.commit(attempt, (e) => e.kind === 'text');
  }

  /** A retried attempt's text that was kept after all; its events were read before it was abandoned. */
  acceptKept(uuids: string[]): void {
    this.accepted.push(...uuids);
    this._revision++;
  }

  // Call before acceptAttempt consumes the deltas.
  attemptOrigins(attempt: AttemptId, textOnly = false): string[] {
    return (this.pending.get(attempt) ?? [])
      .filter(e => !textOnly || e.kind === 'text').map(e => e.uuid);
  }

  private commit(attempt: AttemptId, keep: (event: AttemptEvent) => boolean): void {
    const events = this.pending.get(attempt);
    if (!events) return;                     // consumed or never begun
    this.pending.delete(attempt);
    for (const event of events) if (keep(event)) this.accepted.push(event.uuid);
    this._revision++;
  }

  // History changed without an event-backed message (steer, status snapshot, rule injection, strip).
  mutated(): void {
    this._revision++;
  }

  markSummary(summaryUuid: string, resumeFromEventUuid?: string): void {
    // Never match a repeat against a retired uuid: keep the retained tail plus the new summary.
    const marker = this.accepted.indexOf(summaryUuid);
    const first = resumeFromEventUuid ? this.accepted.indexOf(resumeFromEventUuid) : -1;
    this.accepted = marker >= 0 && first >= 0 && first < marker
      ? this.accepted.slice(first) : [summaryUuid];
    this.transformation = { kind: 'summary', summaryEventUuid: summaryUuid };
    this._revision++;
  }

  // A clear takes the NEXT revision so earlier checkpoints are invalid.
  reset(seed?: AcceptedHistorySeed): void {
    this.pending.clear();
    this.accepted = seed ? [...seed.eventUuids] : [];
    this.transformation = seed?.transformation;
    this._revision = seed?.revision ?? this._revision + 1;
  }

  // A copy: it crosses an async boundary while turns run.
  snapshot(): AcceptedHistoryCaptureSnapshot {
    return { revision: this._revision, eventUuids: [...this.accepted], transformation: this.transformation };
  }
}
