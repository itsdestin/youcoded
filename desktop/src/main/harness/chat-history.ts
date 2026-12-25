// How a live chat reaches disk and comes back: events queued on its one append chain, a summary committed against the
// exact events it retired, and the saved exact history a resume restores.
import { changesThings } from '../inbox/stops';
import { randomUUID } from 'node:crypto';
import { log } from '../logger';
import type { TranscriptEvent, EventOf } from '../../shared/types';
import type { ModelBinding } from '../../shared/provider-types';
import type { HarnessSession, HarnessSessionOpts, AcceptedHistorySnapshot } from './harness-session';
import type { AcceptedHistoryStore } from './accepted-history-store';
import { rebuildHistoryWithOrigins, restorePortableHistory, hasUnpairedToolCalls, rebuildImagePaths } from './history-rebuild';
import { compactionSourceDigest } from './compaction-record';
import { preloadImages } from './image-support';
import { validatedDeltaReferences, type SessionStore } from './session-store';
import type { LiveEntry } from './native-session-host';

/** No cause named: a lock, EMFILE and a bad disk look alike. */
export const TRANSCRIPT_UNREADABLE_MESSAGE = "This conversation's saved data couldn't be read just now. Try again in a moment.";

/** Events that end a turn: history is settled and the store has flushed, so a checkpoint can be published. */
const CONTINUATION_BOUNDARY = new Set<TranscriptEvent['type']>(['turn-complete', 'user-interrupt', 'session-error']);

/** What a reply in progress leaves behind: a saved line of one of these with no ending after it was cut off. */
const REPLY_ACTIVITY = new Set<TranscriptEvent['type']>(['user-message', 'assistant-text', 'assistant-thinking', 'tool-use', 'tool-result', 'skill-invoked']);

/** The events a rebuilt history is made of: everything after the last clear. */
function persistedUuidsAfterLastClear(events: TranscriptEvent[]): string[] {
  let start = 0;
  events.forEach((event, index) => { if (event.type === 'context-clear') start = index + 1; });
  return events.slice(start).map((event) => event.uuid).filter((uuid): uuid is string => typeof uuid === 'string' && uuid.length > 0);
}

/** A failed transcript write: the handoff must not report this chat (or its parent) as fully saved. */
export function markPersistFailed(entry: LiveEntry): void {
  entry.handoffPersistenceFailed = true;
  if (entry.handoffParentEntry) entry.handoffParentEntry.handoffPersistenceFailed = true;
}

/** Saved exact history for resume. Without it a resume rebuilds and nothing is published. continuationIdentityFor
 *  throws when signed out, which is one more fallback. */
export interface Continuation {
  acceptedHistory?: AcceptedHistoryStore;
  continuationIdentityFor?: (binding: ModelBinding) => string;
}

export class ChatHistory {
  private restored = new WeakMap<HarnessSession, number>();

  constructor(private readonly deps: {
    store: SessionStore;
    continuation: Continuation;
    get: (sessionId: string) => LiveEntry | undefined;
    /** A write still failed after its retries: the person has to hear that the chat is not being saved. */
    notSaved: (sessionId: string, entry: LiveEntry, error: unknown) => void;
  }) {}

  /** The compaction generation the seeded history was restored from. */
  restoredGeneration(session: HarnessSession): number | undefined { return this.restored.get(session); }

  /** Only with an identity resolver: without one nothing published could be restored. */
  private acceptedStore(): AcceptedHistoryStore | undefined {
    return this.deps.continuation.continuationIdentityFor ? this.deps.continuation.acceptedHistory : undefined;
  }

  /** One fixed reason code and no content: a failed checkpoint changes nothing the user sees. */
  private logContinuation(sessionId: string, reason: string, phase: 'publish' | 'restore' = 'publish'): void {
    // The phase tells a failed write from an ordinary rebuild on reopen.
    log('INFO', 'NativeSessionHost',
      phase === 'publish' ? 'accepted-history checkpoint not published' : 'accepted-history checkpoint not restored',
      { sessionId, reason, phase });
  }

  /** The portable checkpoint is the compact-summary line itself. The caller gets the raw append result; only the chain
   *  swallows a rejection. */
  commitCompaction(sessionId: string, session: HarnessSession,
    proposal: Parameters<NonNullable<HarnessSessionOpts['commitCompaction']>>[0]): Promise<EventOf<'compact-summary'>> {
    const entry = this.deps.get(sessionId);
    if (!entry || entry.session !== session || entry.committing) return Promise.reject(new Error('stale-compaction'));
    const generation = entry.compactionGeneration;
    const identityFor = this.deps.continuation.continuationIdentityFor;
    let identity: string | undefined;
    try { identity = identityFor?.(session.binding); } catch { return Promise.reject(new Error('identity-unavailable')); }
    let done!: () => void;
    const settled = new Promise<void>(resolve => { done = resolve; });
    const pending = { uuid: proposal.event.uuid, started: false, settled, done };
    entry.committing = pending;
    const operation = entry.appendChain.then(async () => {
      const flushed = await this.deps.store.flushReferences(sessionId, proposal.eventUuids);
      if (!flushed.ok) throw new Error(flushed.reason);
      const byUuid = new Map(flushed.references.map(ref => [ref.eventUuid, ref]));
      const resumeFrom = byUuid.get(proposal.resumeFromEventUuid);
      const coveredThrough = byUuid.get(proposal.coveredThroughEventUuid);
      // Binds the summary to the exact events on disk, so a shifted pointer cannot silently drop turns.
      const sourceEvents = await this.deps.store.readEventsAsync(sessionId, entry.cwd);
      // Last check before appending. Once started the append wins: a late Stop must not strand a saved record.
      let currentIdentity: string | undefined;
      try { currentIdentity = identityFor?.(session.binding); } catch { throw new Error('identity-unavailable'); }
      if (!resumeFrom || !coveredThrough || this.deps.get(sessionId) !== entry
          || entry.session !== session || entry.compactionGeneration !== generation
          || session.acceptedHistory().revision !== proposal.sourceRevision || currentIdentity !== identity) {
        throw new Error('stale-compaction');
      }
      const record = { v: 1 as const, generation: generation + 1,
        sourceRevision: proposal.sourceRevision, resumeFrom, coveredThrough };
      const event: EventOf<'compact-summary'> = {
        ...proposal.event,
        data: { ...proposal.event.data, compactionRecord: {
          ...record, sourceDigest: compactionSourceDigest(sourceEvents, String(proposal.event.data.summary ?? ''), record),
        } },
      };
      // Advances only for a candidate that reaches the append.
      entry.compactionGeneration = generation + 1;
      pending.started = true;
      await this.deps.store.append(entry.cwd, event);
      return event;
    });
    // A failure reaches the harness but never poisons later appends; success completes when the marker is emitted.
    entry.appendChain = operation.then(() => {}, err => {
      if (entry.committing === pending) entry.committing = undefined;
      // Only if the write started: a candidate rejected earlier left the transcript complete.
      if (pending.started) { markPersistFailed(entry); this.deps.notSaved(sessionId, entry, err); }
      done();
      log('ERROR', 'NativeSessionHost', 'compaction append failed', { sessionId, error: String(err) });
    });
    return operation;
  }

  private compactionMarkerForwarded(entry: LiveEntry, event: TranscriptEvent): boolean {
    const pending = entry.committing;
    if (!pending || pending.uuid !== event.uuid || event.type !== 'compact-summary') return false;
    entry.committing = undefined;
    pending.done();
    return true;
  }

  /** Publishes one history checkpoint; the order matters. Snapshot now; invalidate() before any await, so a stale
   *  publication loses to a /clear; publish on the append chain so cited events are on disk. Never throws. */
  publish(sessionId: string, entry: LiveEntry, reason: string): void {
    const store = this.acceptedStore();
    if (!store) return;
    const snapshot: AcceptedHistorySnapshot = entry.session.acceptedHistory();
    const fence = store.invalidate(sessionId, reason);
    const transcriptPath = this.deps.store.transcriptPath(sessionId, entry.cwd);
    entry.appendChain = entry.appendChain.then(async () => {
      try {
        const revision = await fence;
        const references = await this.deps.store.flushReferences(sessionId, snapshot.eventUuids);
        if (!references.ok) { this.logContinuation(sessionId, references.reason); return; }
        const published = await store.publish({
          sessionId, transcriptPath, binding: snapshot.binding, assemblyDigest: snapshot.assemblyDigest,
          revision, references: references.references, messages: snapshot.messages,
          ...(snapshot.transformation ? { transformation: snapshot.transformation } : {}),
        });
        if (!published.ok) this.logContinuation(sessionId, published.reason);
      } catch {
        this.logContinuation(sessionId, 'publish-failed');
      }
    });
  }

  /** Restores the saved exact history when it matches this transcript, identity and prompt; otherwise rebuilds. Throws
   *  only when the transcript cannot be read. */
  async seed(sessionId: string, cwd: string, session: HarnessSession, current: () => boolean = () => true): Promise<void> {
    const check = () => { if (!current()) throw new Error('This conversation was closed before startup finished.'); };
    check();
    const store = this.acceptedStore();
    // Async: a synchronous read froze the app on resume.
    let persisted: TranscriptEvent[];
    try {
      persisted = await this.deps.store.readEventsAsync(sessionId, cwd);
    } catch (err) {
      // Fail: an empty list would resume with no memory and republish that as the checkpoint.
      log('ERROR', 'NativeSessionHost', 'resume could not read the transcript', { sessionId, error: String(err) });
      throw new Error(TRANSCRIPT_UNREADABLE_MESSAGE);
    }
    check();
    // Portable records cite earlier events, with or without a private checkpoint.
    this.deps.store.hydrateReferences(sessionId, persisted);
    // Pictures are preloaded because the rebuild is synchronous; the limits are this session's provider's.
    const readImage = await preloadImages(rebuildImagePaths(persisted), session.profileSnapshot.imageLimits, () => !current());
    check();
    // Whether plain-text thinking is rebuilt depends on this route and setting.
    const thinking = session.thinkingRebuildMode();
    const portable = restorePortableHistory(persisted, readImage,
      reason => this.logContinuation(sessionId, `portable-${reason}`, 'restore'), thinking);
    if (portable) this.restored.set(session, portable.generation);
    if (store) {
      let identity: string | undefined;
      try { identity = this.deps.continuation.continuationIdentityFor!(session.binding); }
      catch { this.logContinuation(sessionId, 'identity-unavailable', 'restore'); }
      if (identity !== undefined) {
        const restored = await store.restore({
          sessionId, transcriptPath: this.deps.store.transcriptPath(sessionId, cwd),
          binding: identity, assemblyDigest: session.assemblyDigest(),
          // An over-limit picture must fail the restore so the size-gated rebuild wins.
          imageLimits: session.profileSnapshot.imageLimits,
        });
        check();
        // A saved unanswered tool call makes every later request fail; the rebuild repairs pairing.
        if (restored.ok && hasUnpairedToolCalls(restored.messages)) {
          this.logContinuation(sessionId, 'unpaired-tool-call', 'restore');
        } else if (restored.ok) {
          // Old summary checkpoints may cite a retired duplicate; a portable cut needs a matching, validated record.
          const summaryMatches = restored.transformation?.kind !== 'summary' ||
            restored.transformation.summaryEventUuid === portable?.eventUuids[0];
          const active = new Set(portable?.eventUuids ?? []);
          if (portable) for (const event of persisted) if (active.has(event.uuid)) {
            for (const delta of validatedDeltaReferences(event) ?? []) active.add(delta.eventUuid);
          }
          const messageOrigins = restored.transformation?.kind === 'summary'
            ? restored.messageOrigins.map(origin => summaryMatches && origin?.every(uuid => active.has(uuid)) ? origin : null)
            : restored.messageOrigins;
          session.seedHistory(restored.messages, {
            eventUuids: restored.eventUuids, revision: restored.revision,
            transformation: restored.transformation, continuationBinding: identity,
            messageOrigins, restoreMode: 'exact',
          });
          return;
        }
        if (!restored.ok) this.logContinuation(sessionId, restored.reason, 'restore');
      }
    }
    if (portable) {
      // 'reconstructed', not 'exact': a rebuild from a persisted cut must keep emergency fitting on.
      session.seedHistory(portable.messages, {
        restoreMode: 'reconstructed', eventUuids: portable.eventUuids, messageOrigins: portable.origins,
        transformation: { kind: 'summary', summaryEventUuid: portable.eventUuids[0] },
      });
      return;
    }
    // Saved ids after the last clear, so this history becomes durable at its next publication.
    const rebuilt = rebuildHistoryWithOrigins(persisted, readImage, thinking);
    session.seedHistory(rebuilt.messages, { restoreMode: 'reconstructed',
      eventUuids: persistedUuidsAfterLastClear(persisted), messageOrigins: rebuilt.origins });
  }

  /** On reopen (no reply can be in flight): a last reply with no ending was cut off (the chat closed, a quit, a
   *  crash; the file cannot say which, so no cause is named) and would read as finished. Its ending is saved as a passing failure, which every screen already knows how to replay.
   *  Never fails the resume. */
  async endCutOffReply(sessionId: string, cwd: string): Promise<{ midChange: boolean } | null> {
    try {
      const events = await this.deps.store.readEventsAsync(sessionId, cwd);
      let last: TranscriptEvent | undefined;
      for (let i = events.length - 1; i >= 0 && !last; i--) {
        const type = events[i].type;
        if (CONTINUATION_BOUNDARY.has(type) || type === 'context-clear') return null;
        if (REPLY_ACTIVITY.has(type)) last = events[i];
      }
      if (!last) return null;
      const open = new Map<string, string>();
      for (const e of events) {
        const d = e.data as { toolUseId?: string; toolName?: string };
        if (e.type === 'tool-use' && d.toolUseId) open.set(d.toolUseId, String(d.toolName));
        else if (e.type === 'tool-result' && d.toolUseId) open.delete(d.toolUseId);
      }
      await this.deps.store.append(cwd, { type: 'session-error', sessionId, uuid: randomUUID(), timestamp: last.timestamp,
        data: { text: 'This reply didn\'t finish.', errorCode: 'cut-off', errorKind: 'temporary' } });
      return { midChange: [...open.values()].some(changesThings) };
    } catch (error) {
      log('WARN', 'NativeSessionHost', 'could not mark a cut-off reply', { sessionId, error: String(error) });
      return null;
    }
  }

  /** Queues one event on the chat's append chain (SessionStore appends are not re-entrant) and publishes at a turn
   *  boundary. False = a compaction marker the commit already wrote. */
  persist(sessionId: string, cwd: string, entry: LiveEntry, event: TranscriptEvent, failure: string): boolean {
    if (this.compactionMarkerForwarded(entry, event)) return false;
    entry.appendChain = entry.appendChain
      .then(() => this.deps.store.append(cwd, event))
      .catch((err) => {
        markPersistFailed(entry);
        log('ERROR', 'NativeSessionHost', failure, { sessionId, type: event.type, error: String(err) });
        this.deps.notSaved(sessionId, entry, err);
      });
    // After the append, so publication sees it on disk.
    if (CONTINUATION_BOUNDARY.has(event.type)) this.publish(sessionId, entry, 'turn-boundary');
    return true;
  }
}
