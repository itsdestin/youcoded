// Native session persistence (Phase 0 spec §3): line 1 = header, lines 2+ =
// transcript events. Streaming deltas are coalesced per partId before hitting
// disk (one event per part — identical reducer state on replay, ~50x smaller
// files). 'session-error' IS persisted (only its user-facing fields — see append)
// so a reopened chat whose last turn failed can show the same error note; the
// renderer drops it as soon as anything newer follows (chat-reducer HISTORY_PAGE_LOADED).
// The streaming-watchdog heartbeats (stall warning + clear — a text-less, partId-less
// assistant-thinking) stay display-only: a replayed stall countdown on a long-since
// completed turn is meaningless.
import { looseData, type TranscriptEvent, type EventOf } from '../../shared/types';
import type { ModelBinding } from '../../shared/provider-types';
// WHY nativeStoreSlug (NOT the CC mirror): the slug is the FROZEN app-private
// rule (slug-encoding.ts) — deliberately NOT CC's; changing it orphans
// existing native transcripts. It disagrees with ccProjectSlug on a cwd like
// 'c:\Users\d\proj' (see session-store.test.ts's slug-divergence pin).
// conversations/service.ts's localJsonlPath mirrors this same convention for
// native paths.
import { nativeStoreSlug } from '../slug-encoding';
import { NativeHome } from '../native-home';
import { shortenPathTokens, stripLeadingAttachmentPaths } from '../conversations/naming-core';
import { createScanCache, type ScanCache } from '../scan-cache';
import path from 'path';

export interface NativeSessionHeader {
  v: 1;
  sessionId: string;
  harnessId: string;
  binding: ModelBinding;
  cwd: string;
  createdAt: number;
  title?: string;
  /** Optional creation-time snapshot for ordinary root sessions. */
  stepGuard?: number;
  // Specialists (spec 2026-08-11 §1): children are ordinary sessions marked
  // by parentage; additive so v1 files need no migration.
  parentSessionId?: string;
  sessionKind?: 'root' | 'specialist';
  agentType?: string;
}

export interface NativeSessionListEntry extends NativeSessionHeader {
  mtimeMs: number;
  sizeBytes: number;
  slug: string;
}

// The two streaming-delta event types that arrive as per-token fragments and
// get merged by partId in the chat reducer — so they can be merged the same
// way on disk without changing what a replay produces.
const COALESCED_TYPES = new Set(['assistant-text', 'assistant-thinking']);
/** The two coalescible event shapes. A guard (not just the Set) so the coalescing
 *  branch below can read/append `data.text` and `data.partId` with the compiler's
 *  blessing. The Set stays the single source of truth for WHICH types. */
type CoalescedEvent = EventOf<'assistant-text' | 'assistant-thinking'>;
/** The buffered CLONE of a part's first delta ({...} on both levels so later
 *  caller-side mutation can't reach into what we'll persist). The inner spread is
 *  SHALLOW — safe because delta data is text+partId only; revisit if a coalesced
 *  delta ever gains a nested field. Generic so the clone keeps the event's own
 *  type (a spread of a union otherwise loses which `data` goes with which `type`). */
function withFirstReference<E extends CoalescedEvent>(event: E): E {
  return { ...event, data: { ...event.data,
    // WHY: persist the first UUID and every later range so a reopened
    // checkpoint can prove a tail endpoint in this coalesced part.
    ...(event.uuid ? { deltaReferences: [{ eventUuid: event.uuid, start: 0,
      end: String(event.data?.text ?? '').length }] } : {}),
  } };
}
function isCoalesced(event: TranscriptEvent): event is CoalescedEvent {
  return COALESCED_TYPES.has(event.type);
}

// Resume Browser fallback title length — native sessions have no CC
// auto-title hook, so the first user message stands in.
const DERIVED_TITLE_MAX = 60;

export interface PersistedEventReference {
  eventUuid: string;
  anchorUuid: string;
  type: TranscriptEvent['type'];
  partId?: string;
  start: number;
  end: number;
}

/** Verify that every UUID/offset survived coalescing in the persisted anchor.
 * Missing metadata is an older transcript, NOT evidence for a later delta. */
// WHY the loose view (M5): `event` came off DISK, so `deltaReferences` is
// UNTRUSTED — only checked by the loop below, never assumed to be a DeltaRef[].
export function validatedDeltaReferences(event: TranscriptEvent): Array<{ eventUuid: string; start: number; end: number }> | null {
  const data = looseData(event);
  const candidates: unknown = data.deltaReferences;
  if (!Array.isArray(candidates) || !candidates.length || !event.uuid ||
      !COALESCED_TYPES.has(event.type) || data.partId == null) return null;
  const length = String(data.text ?? '').length;
  const seen = new Set<string>();
  let end = 0;
  for (const item of candidates) {
    if (!item || typeof item.eventUuid !== 'string' || !item.eventUuid || seen.has(item.eventUuid) ||
        !Number.isSafeInteger(item.start) || !Number.isSafeInteger(item.end) ||
        item.start !== end || item.end < item.start || item.end > length) return null;
    if (seen.size === 0 && item.eventUuid !== event.uuid) return null;
    seen.add(item.eventUuid);
    end = item.end;
  }
  return end === length ? candidates : null;
}

/** map() with at most `limit` promises in flight; results in input order. */
async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

/** Newest activity first — mtime moves on every append, which is exactly
 *  "last active" for a single-writer JSONL file. Shared by list/listAsync. */
function sortNewestFirst(rows: NativeSessionListEntry[]): NativeSessionListEntry[] {
  rows.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return rows;
}

/** Longest error message kept on disk (characters, ellipsis included). */
export const SAVED_ERROR_TEXT_MAX = 2000;

export class SessionStore {
  // One open (still-streaming) part per session, buffered until flushed by a
  // different partId, a non-delta event, or a turn boundary. The slug is
  // captured alongside the event because flush happens on a LATER append call
  // and must write to the same file the part started in.
  //
  // KNOWN LIMITATION (deliberate, do not fix here): a part still buffered at
  // process exit is lost unless a turn-boundary event flushed it first.
  // HarnessSession always ends turns with turn-complete / user-interrupt /
  // session-error — all three flush the open part — so in practice parts flush every
  // turn, and a hard crash mid-stream loses at most the one in-flight part.
  private open = new Map<string, { slug: string; event: CoalescedEvent }>();
  // Successful append authority, kept separately from the buffered public event.
  // Later deltas map to byte ranges under the first event UUID that reaches disk.
  private references = new Map<string, Map<string, PersistedEventReference>>();
  private failed = new Set<string>();

  constructor(private home: NativeHome) {}

  /** Absolute path of this session's JSONL — the file a private continuation
   *  manifest names, digests and re-reads. Derived here (not by the caller) so
   *  the slug encoding stays in this file's hands. */
  transcriptPath(sessionId: string, cwd: string): string {
    return this.home.sessionFilePath(nativeStoreSlug(cwd), sessionId);
  }

  /**
   * Re-register references for events THIS process never appended (resume).
   *
   * WHY: `references` is in-memory, so after a restart a resumed session's
   * accepted uuids — whether they came from a restored manifest or from the
   * rebuild fallback — resolve to nothing, and every later publication would
   * fail with `unknown-reference`. Rebuilding them from the persisted lines is
   * exact: a line on disk IS the anchor, and a coalesced part's persisted text
   * now carries validated delta witnesses; legacy lines lacking them retain
   * only the anchor's whole-part reference.
   * Never overwrites a live reference — this process's own appends win.
   * Takes the already-read events so a resume reads the JSONL exactly once.
   */
  hydrateReferences(sessionId: string, events: TranscriptEvent[]): void {
    const refs = this.referenceMap(sessionId);
    for (const event of events) {
      if (!event.uuid || refs.has(event.uuid)) continue;
      // Loose view: these events were read off disk, so any field may be absent.
      const data = looseData(event);
      const partId = data.partId;
      const coalesced = COALESCED_TYPES.has(event.type) && partId != null;
      if (coalesced) {
        const deltas = validatedDeltaReferences(event);
        if (deltas) {
          for (const delta of deltas) if (!refs.has(delta.eventUuid)) refs.set(delta.eventUuid, {
            ...delta, anchorUuid: event.uuid, type: event.type, partId: String(partId),
          });
          continue;
        }
        // Corrupt witness metadata is not the same as a pre-witness transcript.
        if (data.deltaReferences !== undefined) continue;
      }
      refs.set(event.uuid, {
        eventUuid: event.uuid, anchorUuid: event.uuid, type: event.type,
        ...(coalesced ? { partId: String(partId) } : {}),
        start: 0,
        end: coalesced ? String(data.text ?? '').length : JSON.stringify(event.data ?? {}).length,
      });
    }
  }

  /** Write the session header as line 1 of a fresh session file. */
  async create(header: NativeSessionHeader): Promise<void> {
    await this.home.appendSessionLine(nativeStoreSlug(header.cwd), header.sessionId, header);
  }

  /**
   * Persist one transcript event, coalescing streaming deltas.
   * Takes cwd (not slug) because callers naturally hold the session's cwd —
   * the slug is derived here so the CC-compatible encoding stays in one place.
   */
  async append(cwd: string, event: TranscriptEvent): Promise<void> {
    // WHY persisted (2026-12-21): this used to be display-only, so a chat that
    // ended in a provider error reopened looking cut off, with no explanation.
    // It is a turn boundary too: the generic path below flushes the open part
    // first, so the partial assistant text the user saw live is saved before it.
    // WHY a whitelist rebuild: the line on disk carries ONLY what the error note
    // already shows (message, code, kind, spend) — never any other field the
    // event might gain (headers, request bodies, keys).
    if (event.type === 'session-error') {
      const { text, errorCode, errorKind, usage } = event.data ?? ({} as typeof event.data);
      // WHY a cap: a provider can answer with a huge body; the red note never needs it all
      // and it must not bloat the saved chat. Cut with an ellipsis so the cut is visible.
      const capped = typeof text === 'string' && text.length > SAVED_ERROR_TEXT_MAX
        ? text.slice(0, SAVED_ERROR_TEXT_MAX - 1) + '…' : text;
      event = {
        ...event,
        data: {
          text: capped,
          ...(errorCode ? { errorCode } : {}),
          ...(errorKind ? { errorKind } : {}),
          ...(usage ? { usage } : {}),
        },
      };
    }

    // Manual stall Retry: the attempt that wrote these parts is being abandoned
    // and its text is being erased on screen. Discard a matching open buffer
    // WITHOUT writing its text, but persist the tombstone so an already-flushed
    // part is excluded on restart. This runs before the heartbeat filter below.
    //
    // A previous part may already have flushed when the stream changed parts
    // or called a tool. The tombstone is append-only too: replay removes those
    // retired parts without rewriting the transcript's earlier lines.
    if (event.type === 'assistant-thinking' && event.data?.dropPart) {
      const open = this.open.get(event.sessionId);
      if (open && event.data.dropPart.partIds.includes(String(open.event.data?.partId))) {
        this.open.delete(event.sessionId);
      }
      // WHY: an earlier part can already be on disk if a second part opened.
      // The retry tombstone must survive restart, or the discarded answer
      // re-enters both the visible transcript and the portable model tail.
      await this.home.appendSessionLine(nativeStoreSlug(cwd), event.sessionId, event);
      if (event.uuid) this.referenceMap(event.sessionId).set(event.uuid, {
        eventUuid: event.uuid, anchorUuid: event.uuid, type: event.type,
        start: 0, end: JSON.stringify(event.data ?? {}).length,
      });
      return;
    }

    // Streaming-watchdog heartbeats (the stall warning and its clear) are
    // transient UI signals — an assistant-thinking with NO text and NO partId.
    // Display-only: never persisted (a replayed stall countdown on a long-since
    // completed turn is meaningless), and — unlike session-error — NOT a turn
    // boundary, so it must NOT flush the open streaming part. (Reasoning deltas
    // always carry text + partId, so they never match here.)
    if (event.type === 'assistant-thinking' && !event.data?.text && !event.data?.partId) {
      return;
    }

    const slug = nativeStoreSlug(cwd);
    // Loose view of the payload: callers also hand this store events that are not
    // coalescible, and a malformed one may lack `data` (hence the `?.`s below).
    const partId = looseData(event).partId;

    if (isCoalesced(event) && partId) {
      const open = this.open.get(event.sessionId);
      if (open && open.event.type === event.type && open.event.data?.partId === partId) {
        // Same still-streaming part: concatenate into the buffered CLONE.
        // The clone (made below when the part opened) is what makes this safe
        // — we never mutate an object the caller still owns.
        const start = String(open.event.data.text ?? '').length;
        const delta = String(event.data?.text ?? '');
        open.event.data.text = String(open.event.data.text ?? '') + delta;
        if (event.uuid && open.event.uuid) {
          this.referenceMap(event.sessionId).set(event.uuid, {
            eventUuid: event.uuid, anchorUuid: open.event.uuid, type: event.type,
            partId: String(partId), start, end: start + delta.length,
          });
          // WHY: the original delta UUID would otherwise vanish when this
          // buffer flushes. Keep only positional witnesses, never repeated text.
          open.event.data.deltaReferences?.push({ eventUuid: event.uuid, start, end: start + delta.length });
        }
        return;
      }
      // A different part started: the previous one is complete — flush it,
      // then buffer a CLONE of this event ({...} on both levels so later
      // caller-side mutation can't reach into what we'll persist). The inner
      // spread is a SHALLOW clone — safe because delta data is text+partId
      // only; revisit if a coalesced delta ever gains a nested field.
      // slug is captured on the entry so flush writes to the file this part
      // opened in (cwd is header-fixed per session, so it never actually
      // differs, but pinning it keeps flush self-contained).
      await this.flush(event.sessionId);
      this.open.set(event.sessionId, {
        slug,
        event: withFirstReference(event),
      });
      if (event.uuid) {
        const textLength = String(event.data?.text ?? '').length;
        this.referenceMap(event.sessionId).set(event.uuid, {
          eventUuid: event.uuid, anchorUuid: event.uuid, type: event.type,
          partId: String(partId), start: 0, end: textLength,
        });
      }
      return;
    }

    // Any non-delta event is a part boundary: flush the open part first so
    // on-disk ordering matches the order the reducer saw events live. That
    // guarantee holds under SERIALIZED appends only — callers must await each
    // append before firing the next for a session (the host serializes per
    // session); un-awaited overlapping appends could interleave the underlying
    // file writes and scramble on-disk order.
    await this.flush(event.sessionId);
    try {
      await this.home.appendSessionLine(slug, event.sessionId, event);
      if (event.uuid) this.referenceMap(event.sessionId).set(event.uuid, {
        eventUuid: event.uuid, anchorUuid: event.uuid, type: event.type,
        start: 0, end: JSON.stringify(event.data ?? {}).length,
      });
    } catch (error) {
      this.failed.add(event.sessionId);
      throw error;
    }
  }

  /**
   * Explicit continuation barrier: flush an open referenced part, then return
   * only references whose underlying append completed successfully.
   */
  async flushReferences(sessionId: string, eventUuids: string[]): Promise<
    { ok: true; references: PersistedEventReference[] } | { ok: false; reason: 'persistence-failed' | 'unknown-reference' }
  > {
    try { await this.flush(sessionId); } catch { return { ok: false, reason: 'persistence-failed' }; }
    if (this.failed.has(sessionId)) return { ok: false, reason: 'persistence-failed' };
    const refs = this.references.get(sessionId);
    const references = eventUuids.map(uuid => refs?.get(uuid));
    if (references.some(ref => !ref)) return { ok: false, reason: 'unknown-reference' };
    return { ok: true, references: references as PersistedEventReference[] };
  }

  private referenceMap(sessionId: string): Map<string, PersistedEventReference> {
    let refs = this.references.get(sessionId);
    if (!refs) { refs = new Map(); this.references.set(sessionId, refs); }
    return refs;
  }

  /** Write the buffered open part (if any) and clear it. */
  private async flush(sessionId: string): Promise<void> {
    const open = this.open.get(sessionId);
    if (!open) return;
    // Delete BEFORE the async write so a re-entrant append during the await
    // can't double-flush the same part.
    this.open.delete(sessionId);
    try {
      await this.home.appendSessionLine(open.slug, sessionId, open.event);
    } catch (error) {
      // WHY: a brief disk/lock error used to throw the streamed text away for
      // good while the save barrier still said "all saved". Put the part back
      // (unless a newer part has since opened) so a later flush retries it,
      // and mark the session failed so nothing claims the history is saved.
      // A retry that half-wrote a line is harmless: reads dedup by uuid.
      if (!this.open.has(sessionId)) this.open.set(sessionId, open);
      this.failed.add(sessionId);
      throw error;
    }
  }

  /**
   * Host is destroying ONE session mid-stream (graceful teardown, not a crash):
   * persist its in-flight part so the partial text the user saw live survives,
   * and — since flush() deletes the map entry — drop the buffered reference so
   * the open map can't leak. Must NOT silently discard the part.
   */
  async dispose(sessionId: string): Promise<void> {
    try { await this.flush(sessionId); }
    finally {
      // WHY: the host has drained its append chain; closed-session UUID ranges
      // and failure flags have no remaining reader. Resume hydrates from disk.
      this.references.delete(sessionId);
      this.failed.delete(sessionId);
      // WHY: flush() puts a part back after a failed write so a later flush can
      // retry. A destroyed session has no later flush, so a failed final write
      // must not leave its part in the map (it would make quit-time flushAll
      // throw and skip other sessions' parts).
      this.open.delete(sessionId);
    }
  }

  /**
   * App-shutdown path: flush every session's open part before quit so nothing
   * in-flight is lost. Snapshot the key set first — flush() mutates the map.
   */
  async flushAll(): Promise<void> {
    for (const id of [...this.open.keys()]) {
      await this.flush(id);
    }
  }

  /**
   * Does a persisted native session file exist for this id, in any project?
   * Deliberately a readdir-only check (listSessionFiles stats names; it does NOT
   * read file contents like list() does) so callers on user-initiated paths —
   * flagging/noting a session — can ask "is this id native?" without paying a
   * 256KB head-read per session. Used by the phantom-record gate in ipc-handlers.
   */
  has(sessionId: string): boolean {
    return this.home.listSessionFiles().some((f) => f.sessionId === sessionId);
  }

  /** Line 1 of the session file, validated as a v1 header for this session. */
  readHeader(sessionId: string, cwd: string): NativeSessionHeader | null {
    // An UNREADABLE file (readSessionLines throws for anything but ENOENT) is
    // still null here on purpose: every caller already answers null honestly —
    // resume refuses with "its saved data could not be read", a specialist
    // resume says its transcript could not be read, a title falls back to the
    // id. None of them may treat it as a NEW, empty session.
    let lines: unknown[];
    try { lines = this.home.readSessionLines(nativeStoreSlug(cwd), sessionId); } catch { return null; }
    return this.validateHeader(lines[0], sessionId);
  }

  /** readHeader off the main thread, riding out a brief lock (readSessionLinesAsync
   *  retries transient errors). WHY (2026-09-27 review): resume read the header
   *  synchronously FIRST, so a momentary lock refused the resume before any retry. */
  async readHeaderAsync(sessionId: string, cwd: string): Promise<NativeSessionHeader | null> {
    let lines: unknown[];
    try { lines = await this.home.readSessionLinesAsync(nativeStoreSlug(cwd), sessionId); } catch { return null; }
    return this.validateHeader(lines[0], sessionId);
  }

  /**
   * Lines 2+ of the session file. Dedups by uuid on read — the chat reducer
   * does NOT dedup native events, so a torn write or a future double-append
   * must never produce duplicate reducer entries on replay.
   * THROWS when the file exists but cannot be read (NativeHome.readSessionLines):
   * "no events" and "could not read the events" must never look alike.
   */
  readEvents(sessionId: string, cwd: string): TranscriptEvent[] {
    return this.eventsFromLines(this.home.readSessionLines(nativeStoreSlug(cwd), sessionId));
  }

  /** readEvents with the file read off the main thread (2026-09-16 C2); same dedup. */
  async readEventsAsync(sessionId: string, cwd: string): Promise<TranscriptEvent[]> {
    return this.eventsFromLines(await this.home.readSessionLinesAsync(nativeStoreSlug(cwd), sessionId));
  }

  /** Lines 2+ of a session file as typed events, deduped by uuid — see readEvents. */
  private eventsFromLines(lines: unknown[]): TranscriptEvent[] {
    const seen = new Set<string>();
    const out: TranscriptEvent[] = [];
    for (const line of lines.slice(1)) {
      // WHY the cast: `line` is an UNTRUSTED disk shape; it is only checked to be an object
      // with a string `type` below, and every payload read of it uses a default (M5).
      const e = line as TranscriptEvent;
      // Skip anything that isn't a typed event (e.g. a stray header written
      // by a buggy future writer, or junk that happens to parse as JSON).
      if (!e || typeof e !== 'object' || typeof e.type !== 'string') continue;
      // Only dedup when a uuid is present — events without one can't be told
      // apart, and dropping ALL uuid-less events after the first would eat
      // legitimate lines.
      if (e.uuid) {
        if (seen.has(e.uuid)) continue;
        seen.add(e.uuid);
      }
      out.push(e);
    }
    return out;
  }

  /**
   * Every persisted session with header metadata, newest first (Resume Browser).
   * `options.includeChildren` (default false) controls whether specialist
   * child sessions are included: by default they're hidden from the Resume
   * Browser (a child is a normal session file marked by parentage, spec
   * 2026-08-11 §1), so callers must opt in with `{ includeChildren: true }`
   * to see them.
   * WHY bounded head-read (mirrors CC's Resume Browser, 256KB head): we need
   * only the header (line 1) and the first user-message (near the top), so a
   * full read is wasteful — and worse, a file exceeding Node's string cap
   * makes a full read throw, which reads back as [] and would silently drop
   * the session from the list. The tradeoff: a derived title is unavailable if
   * the first user-message somehow sits past 256KB of transcript, which no real
   * session does. readEvents (replay) still reads all lines — it genuinely
   * needs them.
   */
  list(options?: { includeChildren?: boolean }): NativeSessionListEntry[] {
    const includeChildren = options?.includeChildren ?? false;
    const out: NativeSessionListEntry[] = [];
    for (const file of this.home.listSessionFiles()) {
      const entry = this.listEntry(file, this.home.readSessionHead(file.slug, file.sessionId), includeChildren);
      if (entry) out.push(entry);
    }
    return sortNewestFirst(out);
  }

  /** list() with every read off the main thread (2026-09-16 C6) — the form
   *  the Resume Browser and the remote list use. Same rows, same order. */
  async listAsync(options?: { includeChildren?: boolean }): Promise<NativeSessionListEntry[]> {
    const includeChildren = options?.includeChildren ?? false;
    const files = await this.home.listSessionFilesAsync();
    const cache = this.listCache();
    const keyOf = (f: { slug: string; sessionId: string }) => `${f.slug}/${f.sessionId}`;
    // WHY bounded (review, 2026-09-16): opening every session file at once could
    // exhaust file descriptors on a long-used install, and an open failure
    // reads back as "not a native session" — rows would vanish from Resume
    // with no error. Sixteen at a time keeps the read parallel and safe.
    const rows = await mapLimit(files, 16, async (file) => {
      const stat = { size: file.sizeBytes, mtimeMs: file.mtimeMs };
      const hit = await cache.get(keyOf(file), stat);
      if (hit) return hit;
      const lines = await this.home.readSessionHeadAsync(file.slug, file.sessionId);
      // Worked out WITH children so one remembered answer serves both kinds of caller.
      const entry = this.listEntry(file, lines, true);
      const row = { entry, child: !!entry && (entry.sessionKind === 'specialist' || !!entry.parentSessionId) };
      // An empty read is "could not read right now", not an answer — never remember it.
      if (lines.length > 0) cache.set(keyOf(file), stat, row);
      return row;
    });
    cache.prune(new Set(files.map(keyOf)));
    const out: NativeSessionListEntry[] = [];
    for (const r of rows) if (r.entry && (includeChildren || !r.child)) out.push(r.entry);
    return sortNewestFirst(out);
  }

  // WHY remembered across restarts (2026-09-26): this list is read before every
  // Resume open and re-parsed ~1,000 file heads each time (measured 0.8–2 s). A
  // file with the same size and modified time gives the same row. Lives in the
  // app-private home (never synced). See scan-cache.ts.
  private scanCache: ScanCache<{ entry: NativeSessionListEntry | null; child: boolean }> | null = null;
  private listCache() {
    this.scanCache ??= createScanCache(path.join(this.home.root, 'cache', 'native-session-list.json'), 1);
    return this.scanCache;
  }

  /** The name the Resume Browser shows for one session: its header title, else
   *  its opening words. The resume-time title re-apply (native-resume-title.ts)
   *  falls back to this so the header pill says what the row the user clicked
   *  said, instead of 'Resuming…'. undefined when the file has neither. */
  async openingTitle(sessionId: string, cwd: string): Promise<string | undefined> {
    const slug = nativeStoreSlug(cwd);
    const lines = await this.home.readSessionHeadAsync(slug, sessionId);
    return this.listEntry({ slug, sessionId, mtimeMs: 0, sizeBytes: 0 }, lines, true)?.title;
  }

  /** One Resume row from a session file's bounded head, or null when the file
   *  is not a listable native session. Shared by list() and listAsync(). */
  private listEntry(file: { slug: string; sessionId: string; mtimeMs: number; sizeBytes: number }, lines: unknown[], includeChildren: boolean): NativeSessionListEntry | null {
    const header = this.validateHeader(lines[0], file.sessionId);
    if (!header) return null; // torn/foreign file — not a native session we can resume
    // Specialists (spec 2026-08-11 §1): a specialist child is a normal
    // session file, hidden from the default list unless asked for. Guard on
    // BOTH fields — a future writer setting only one must not leak a child.
    if (!includeChildren && (header.sessionKind === 'specialist' || header.parentSessionId)) return null;
    // Title precedence: explicit header title, else derive from
    // the FIRST user-message event — native sessions have no CC auto-title
    // hook, so the opening prompt is the best available label.
    let title = header.title;
    if (!title) {
      for (const line of lines.slice(1)) {
        // Untrusted disk shape (see eventsFromLines); `data?.text != null` below is the check.
        const e = line as TranscriptEvent;
        if (e && typeof e === 'object' && e.type === 'user-message' && e.data?.text != null) {
          // Keep the Resume Browser's raw opening excerpt and cap; only make
          // path tokens readable, without rewriting the persisted user text.
          title = shortenPathTokens(stripLeadingAttachmentPaths(String(e.data.text))).slice(0, DERIVED_TITLE_MAX);
          break;
        }
      }
    }
    return {
      ...header,
      ...(title !== undefined ? { title } : {}),
      mtimeMs: file.mtimeMs,
      sizeBytes: file.sizeBytes,
      slug: file.slug,
    };
  }

  /** A line only counts as a header if it's v1 AND names this exact session. */
  private validateHeader(line: unknown, sessionId: string): NativeSessionHeader | null {
    if (!line || typeof line !== 'object') return null;
    const h = line as NativeSessionHeader;
    if (h.v !== 1 || h.sessionId !== sessionId) return null;
    // WHY normalize additive fields at the persistence boundary: a malformed
    // hand-edited header must resume as the legacy no-guard behavior.
    if (h.stepGuard !== undefined && !(Number.isSafeInteger(h.stepGuard) && h.stepGuard > 0)) {
      const { stepGuard: _invalid, ...safe } = h;
      return safe;
    }
    return h;
  }
}
