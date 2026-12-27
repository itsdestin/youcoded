// Native session persistence: line 1 = header, lines 2+ = transcript events. Streaming deltas are
// coalesced per partId before disk. 'session-error' is persisted (user-facing fields only, see
// append); stall heartbeats stay display-only.
import { looseData, type TranscriptEvent, type EventOf } from '../../shared/types';
import type { ModelBinding } from '../../shared/provider-types';
import type { HarnessManifest } from '../../shared/harness-manifest';
// nativeStoreSlug is the frozen app-private rule, not Claude Code's: changing it orphans existing
// transcripts. conversations/service.ts localJsonlPath mirrors it.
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
  /** Creation-time snapshot for ordinary root sessions. */
  stepGuard?: number;
  /** A person's own assistant as it was when the chat started, so editing it changes new chats only. */
  assistant?: HarnessManifest;
  // Specialists are ordinary sessions marked by parentage (additive, no migration).
  parentSessionId?: string;
  sessionKind?: 'root' | 'specialist';
  agentType?: string;
}

export interface NativeSessionListEntry extends NativeSessionHeader {
  /** `title` is only the chat's first message (or absent): nobody and nothing has named the chat. */
  titleIsOpening?: true;
  mtimeMs: number;
  sizeBytes: number;
  slug: string;
}

/** Header title, else the opening words of the first message. Also what the other devices are told (mesh/first-message.ts). `lines` = the file's head, header first. */
export function openingName(lines: unknown[]): string | undefined {
  const header = lines[0] as { title?: unknown } | undefined;
  if (typeof header?.title === 'string' && header.title) return header.title;
  for (const line of lines.slice(1)) {
    // Untrusted disk shape.
    const e = line as TranscriptEvent;
    if (e && typeof e === 'object' && e.type === 'user-message' && e.data?.text != null) {
      // Shorten path tokens for display without rewriting the persisted text.
      return shortenPathTokens(stripLeadingAttachmentPaths(String(e.data.text))).replace(/\s+/g, ' ').trim().slice(0, DERIVED_TITLE_MAX);
    }
  }
  return undefined;
}

// Delta types merged by partId, which replays identically.
const COALESCED_TYPES = new Set(['assistant-text', 'assistant-thinking']);
// The Set is the source of truth; the guard only types the branch.
type CoalescedEvent = EventOf<'assistant-text' | 'assistant-thinking'>;
// Buffered clone of the first delta so caller mutation cannot reach it. The inner spread is shallow,
// safe only while delta data is text + partId.
function withFirstReference<E extends CoalescedEvent>(event: E): E {
  return { ...event, data: { ...event.data,
    // First uuid plus later ranges, so a reopened checkpoint can prove a tail endpoint.
    ...(event.uuid ? { deltaReferences: [{ eventUuid: event.uuid, start: 0,
      end: String(event.data?.text ?? '').length }] } : {}),
  } };
}
function isCoalesced(event: TranscriptEvent): event is CoalescedEvent {
  return COALESCED_TYPES.has(event.type);
}

// Native sessions have no auto-title hook.
const DERIVED_TITLE_MAX = 60;

export interface PersistedEventReference {
  eventUuid: string;
  anchorUuid: string;
  type: TranscriptEvent['type'];
  partId?: string;
  start: number;
  end: number;
}

// Missing witness metadata means an older transcript, not evidence for a later delta.
// `deltaReferences` came off disk and is untrusted.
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

// mtime moves on every append, so it is "last active".
function sortNewestFirst(rows: NativeSessionListEntry[]): NativeSessionListEntry[] {
  rows.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return rows;
}

/** Cap on saved error text, ellipsis included. */
const SAVED_ERROR_TEXT_MAX = 2000;

/** A disk line is untrusted: an event has at least a type; a header or junk does not. */
function isStoredEvent(line: unknown): line is TranscriptEvent {
  return !!line && typeof line === 'object' && typeof (line as TranscriptEvent).type === 'string';
}

export class SessionStore {
  // One open streaming part per session. A part still buffered at process exit is lost; every turn
  // ends with a boundary event that flushes it.
  private open = new Map<string, { slug: string; event: CoalescedEvent }>();
  // Only successful appends; later deltas map to byte ranges under the first uuid on disk.
  private references = new Map<string, Map<string, PersistedEventReference>>();
  private failed = new Set<string>();
  /** Waits between tries of a failed line write: a scanner's or sync tool's brief lock clears within a second. */
  retryDelaysMs: readonly number[] = [50, 250, 1000];

  constructor(private home: NativeHome) {}

  /** One line, tried again after a short wait. The caller's append chain keeps order; a half-written first try is
   *  closed off by appendSessionLine and reads dedupe by uuid. */
  private async writeLine(slug: string, sessionId: string, line: unknown): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try { return await this.home.appendSessionLine(slug, sessionId, line); }
      catch (error) {
        const wait = this.retryDelaysMs[attempt];
        // No waiting on a full or read-only disk, or once this chat already failed: every queued line would wait
        // again, and closing the chat waits for the queue.
        const code = (error as NodeJS.ErrnoException)?.code ?? '';
        if (wait === undefined || this.failed.has(sessionId) || ['ENOSPC', 'EDQUOT', 'EROFS'].includes(code)) throw error;
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  }

  // Derived here so slug encoding stays in this file.
  transcriptPath(sessionId: string, cwd: string): string {
    return this.home.sessionFilePath(nativeStoreSlug(cwd), sessionId);
  }

  /**
   * Rebuild `references` from persisted lines on resume, else every later publish fails with
   * `unknown-reference`. Legacy lines lack delta witnesses and keep only the whole-part reference.
   * Never overwrites this process's own appends.
   */
  hydrateReferences(sessionId: string, events: TranscriptEvent[]): void {
    const refs = this.referenceMap(sessionId);
    for (const event of events) {
      if (!event.uuid || refs.has(event.uuid)) continue;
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
        // Corrupt witness metadata is not a pre-witness transcript.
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

  async create(header: NativeSessionHeader): Promise<void> {
    await this.home.appendSessionLine(nativeStoreSlug(header.cwd), header.sessionId, header);
  }

  // Takes cwd, not slug: the slug is derived here.
  async append(cwd: string, event: TranscriptEvent): Promise<void> {
    // Persisted so a reopened chat shows why it ended. A turn boundary, so the open part is flushed
    // first. Whitelisted fields only: never headers, request bodies or keys.
    if (event.type === 'session-error') {
      const { text, errorCode, errorKind, usage, model, providerType } = event.data ?? ({} as typeof event.data);
      // A provider body can be huge.
      const capped = typeof text === 'string' && text.length > SAVED_ERROR_TEXT_MAX
        ? text.slice(0, SAVED_ERROR_TEXT_MAX - 1) + '…' : text;
      event = {
        ...event,
        data: {
          text: capped,
          ...(errorCode ? { errorCode } : {}),
          ...(errorKind ? { errorKind } : {}),
          ...(model ? { model } : {}),
          ...(providerType ? { providerType } : {}),
          ...(usage ? { usage } : {}),
        },
      };
    }

    // Manual stall Retry: drop a matching open buffer unwritten, and persist the tombstone so parts
    // already flushed are excluded on replay, or the discarded answer returns.
    if (event.type === 'assistant-thinking' && event.data?.dropPart) {
      const open = this.open.get(event.sessionId);
      if (open && event.data.dropPart.partIds.includes(String(open.event.data?.partId))) {
        this.open.delete(event.sessionId);
      }
      await this.writeLine(nativeStoreSlug(cwd), event.sessionId, event);
      if (event.uuid) this.referenceMap(event.sessionId).set(event.uuid, {
        eventUuid: event.uuid, anchorUuid: event.uuid, type: event.type,
        start: 0, end: JSON.stringify(event.data ?? {}).length,
      });
      return;
    }

    // Stall heartbeats (no text, no partId) are never persisted and are not a turn boundary.
    if (event.type === 'assistant-thinking' && !event.data?.text && !event.data?.partId) {
      return;
    }

    const slug = nativeStoreSlug(cwd);
    // A malformed event may lack `data`.
    const partId = looseData(event).partId;

    if (isCoalesced(event) && partId) {
      const open = this.open.get(event.sessionId);
      if (open && open.event.type === event.type && open.event.data?.partId === partId) {
        // We append into our own clone, never the caller's object.
        const start = String(open.event.data.text ?? '').length;
        const delta = String(event.data?.text ?? '');
        open.event.data.text = String(open.event.data.text ?? '') + delta;
        if (event.uuid && open.event.uuid) {
          this.referenceMap(event.sessionId).set(event.uuid, {
            eventUuid: event.uuid, anchorUuid: open.event.uuid, type: event.type,
            partId: String(partId), start, end: start + delta.length,
          });
          // Keep positional witnesses so later delta uuids survive the flush.
          open.event.data.deltaReferences?.push({ eventUuid: event.uuid, start, end: start + delta.length });
        }
        return;
      }
      // New part: flush the old, buffer a clone (shallow, see withFirstReference). The slug is kept
      // so flush writes to the same file.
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

    // Flush before any non-delta so disk order matches live order. Holds only if callers await
    // each append (the host serializes per session).
    await this.flush(event.sessionId);
    try {
      await this.writeLine(slug, event.sessionId, event);
      if (event.uuid) this.referenceMap(event.sessionId).set(event.uuid, {
        eventUuid: event.uuid, anchorUuid: event.uuid, type: event.type,
        start: 0, end: JSON.stringify(event.data ?? {}).length,
      });
    } catch (error) {
      this.failed.add(event.sessionId);
      throw error;
    }
  }

  // Continuation barrier: flush, then return only references whose append succeeded.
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

  private async flush(sessionId: string): Promise<void> {
    const open = this.open.get(sessionId);
    if (!open) return;
    // Delete before the await so a re-entrant append cannot double-flush.
    this.open.delete(sessionId);
    try {
      await this.writeLine(open.slug, sessionId, open.event);
    } catch (error) {
      // Put the part back so a later flush retries, and mark the session failed so nothing claims
      // it is saved. A half-written retry is harmless: reads dedup by uuid.
      if (!this.open.has(sessionId)) this.open.set(sessionId, open);
      this.failed.add(sessionId);
      throw error;
    }
  }

  // One session destroyed mid-stream: the partial text the user saw must be saved.
  async dispose(sessionId: string): Promise<void> {
    try { await this.flush(sessionId); }
    finally {
      // The host has drained its appends; resume hydrates from disk.
      this.references.delete(sessionId);
      this.failed.delete(sessionId);
      // No later flush will retry, and a left-over part would make quit-time flushAll throw and skip
      // other sessions.
      this.open.delete(sessionId);
    }
  }

  // Shutdown. Snapshot keys first: flush() mutates the map.
  async flushAll(): Promise<void> {
    for (const id of [...this.open.keys()]) {
      await this.flush(id);
    }
  }

  // readdir only, so user-initiated paths can ask "is this id native?" without reading files.
  has(sessionId: string): boolean {
    return this.home.listSessionFiles().some((f) => f.sessionId === sessionId);
  }

  // Line 1, validated as a v1 header for this session.
  readHeader(sessionId: string, cwd: string): NativeSessionHeader | null {
    // An unreadable file is null too; no caller may treat it as a new, empty session.
    let lines: unknown[];
    try { lines = this.home.readSessionLines(nativeStoreSlug(cwd), sessionId); } catch { return null; }
    return this.validateHeader(lines[0], sessionId);
  }

  // Async with retries, so a momentary lock does not refuse a resume.
  async readHeaderAsync(sessionId: string, cwd: string): Promise<NativeSessionHeader | null> {
    let line: unknown;
    try { line = await this.home.readSessionFirstLineAsync(nativeStoreSlug(cwd), sessionId); } catch { return null; }
    return this.validateHeader(line, sessionId);
  }

  // Lines 2+, deduped by uuid (the reducer does not). Throws when the file cannot be read:
  // "no events" and "unreadable" must never look alike.
  readEvents(sessionId: string, cwd: string): TranscriptEvent[] {
    return this.eventsFromLines(this.home.readSessionLines(nativeStoreSlug(cwd), sessionId));
  }

  // readEvents off the main thread.
  async readEventsAsync(sessionId: string, cwd: string): Promise<TranscriptEvent[]> {
    return this.eventsFromLines(await this.home.readSessionLinesAsync(nativeStoreSlug(cwd), sessionId));
  }

  /** The last `turns` user turns ending before byte `before` (null = the end of the file): the same events
   *  readEvents would give for that stretch, read from the end so the cost does not grow with the chat.
   *  `start` is the `before` of the next older page; null = nothing older. */
  async readPageAsync(sessionId: string, cwd: string, before: number | null, turns: number): Promise<{ events: TranscriptEvent[]; start: number | null }> {
    const newestFirst: unknown[] = [];
    const userTurns = new Set<string | number>();
    let boundary = 0;
    let start: number | null = null;
    for await (const { offset, value } of this.home.readSessionLinesBackwards(nativeStoreSlug(cwd), sessionId, before)) {
      if (offset === 0) break; // the header
      if (!isStoredEvent(value)) continue;
      // Older events exist only if one is actually found: a header alone is not a page.
      if (userTurns.size === turns) { start = boundary; break; }
      newestFirst.push(value);
      if (value.type === 'user-message') {
        userTurns.add(value.uuid || offset);
        boundary = offset;
      }
    }
    return { events: this.dedupEvents(newestFirst.reverse()), start };
  }

  private eventsFromLines(lines: unknown[]): TranscriptEvent[] {
    return this.dedupEvents(lines.slice(1));
  }

  private dedupEvents(lines: unknown[]): TranscriptEvent[] {
    const seen = new Set<string>();
    const out: TranscriptEvent[] = [];
    for (const e of lines) {
      // Skip stray headers or junk.
      if (!isStoredEvent(e)) continue;
      // Events without a uuid cannot be told apart, so keep them all.
      if (e.uuid) {
        if (seen.has(e.uuid)) continue;
        seen.add(e.uuid);
      }
      out.push(e);
    }
    return out;
  }

  /** Every listable native session, newest first. */
  async listAsync(options?: { includeChildren?: boolean }): Promise<NativeSessionListEntry[]> {
    const includeChildren = options?.includeChildren ?? false;
    const files = await this.home.listSessionFilesAsync();
    const cache = this.listCache();
    const keyOf = (f: { slug: string; sessionId: string }) => `${f.slug}/${f.sessionId}`;
    // Bounded: exhausting file descriptors would read as "not a native session" and drop rows.
    const rows = await mapLimit(files, 16, async (file) => {
      const stat = { size: file.sizeBytes, mtimeMs: file.mtimeMs };
      const hit = await cache.get(keyOf(file), stat);
      if (hit) return hit;
      const lines = await this.home.readSessionHeadAsync(file.slug, file.sessionId);
      // Computed with children so one cache entry serves both kinds of caller.
      const entry = this.listEntry(file, lines, true);
      const row = { entry, child: !!entry && (entry.sessionKind === 'specialist' || !!entry.parentSessionId) };
      // An empty read is "could not read", never remembered.
      if (lines.length > 0) cache.set(keyOf(file), stat, row);
      return row;
    });
    cache.prune(new Set(files.map(keyOf)));
    const out: NativeSessionListEntry[] = [];
    for (const r of rows) if (r.entry && (includeChildren || !r.child)) out.push(r.entry);
    return sortNewestFirst(out);
  }

  // Persisted across restarts (app-private, never synced): same size and mtime give the same row.
  private scanCache: ScanCache<{ entry: NativeSessionListEntry | null; child: boolean }> | null = null;
  private listCache() {
    this.scanCache ??= createScanCache(path.join(this.home.root, 'cache', 'native-session-list.json'), 2);
    return this.scanCache;
  }

  // Header title, else opening words; native-resume-title.ts falls back to this.
  async openingTitle(sessionId: string, cwd: string): Promise<string | undefined> {
    const slug = nativeStoreSlug(cwd);
    const lines = await this.home.readSessionHeadAsync(slug, sessionId);
    return this.listEntry({ slug, sessionId, mtimeMs: 0, sizeBytes: 0 }, lines, true)?.title;
  }

  // Built from the file's bounded head; null = not a listable native session.
  private listEntry(file: { slug: string; sessionId: string; mtimeMs: number; sizeBytes: number }, lines: unknown[], includeChildren: boolean): NativeSessionListEntry | null {
    const header = this.validateHeader(lines[0], file.sessionId);
    if (!header) return null; // torn/foreign file — not a native session we can resume
    // Specialist children are hidden by default. Check both fields so a partial writer cannot leak one.
    if (!includeChildren && (header.sessionKind === 'specialist' || header.parentSessionId)) return null;
    // No auto-title hook, so the first user message is the label.
    const title = openingName([header, ...lines.slice(1)]);
    // The saved instructions are only for resume; a list of chats has no use for them.
    const { assistant: _assistant, ...listed } = header;
    return {
      ...listed,
      ...(title !== undefined ? { title } : {}),
      ...(header.title ? {} : { titleIsOpening: true as const }),
      mtimeMs: file.mtimeMs,
      sizeBytes: file.sizeBytes,
      slug: file.slug,
    };
  }

  // v1 and this exact session.
  private validateHeader(line: unknown, sessionId: string): NativeSessionHeader | null {
    if (!line || typeof line !== 'object') return null;
    const h = line as NativeSessionHeader;
    if (h.v !== 1 || h.sessionId !== sessionId) return null;
    // A malformed hand-edited header resumes as no-guard.
    if (h.stepGuard !== undefined && !(Number.isSafeInteger(h.stepGuard) && h.stepGuard > 0)) {
      const { stepGuard: _invalid, ...safe } = h;
      return safe;
    }
    return h;
  }
}
