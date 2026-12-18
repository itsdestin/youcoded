import * as fs from 'fs';
import * as path from 'path';
import { createHash } from 'crypto';
import type { ModelMessage } from 'ai';
// WHY looseData everywhere below (M5): every event here was read back off DISK
// (the accepted-history reader parses JSONL lines and checks only `type`/`uuid`),
// and these helpers look at a field BY EVENT KIND LOOKED UP AT RUNTIME, not by a
// narrowed compile-time type. The loose view says exactly that: any payload field
// may be there or not, and the existing `?? ''` / `?? {}` defaults stay in force.
import { looseData, type TranscriptEvent } from '../../shared/types';
import type { PersistedEventReference } from './session-store';
import { imageCollapsedToolResultText, isAppGenerated, markAppGenerated, prunedToolResultText } from './compaction';
import { restoreContinuationSizing, durableContinuationSizing } from './openai-continuation';
import { imageDimensions, withinImageLimits, imageNote, parseImageNote, type ImageNote } from './image-support';
import type { ImageLimits } from './capability-profile';

const VERSION = 1;
export const ACCEPTED_HISTORY_MAX_BYTES = 16 * 1024 * 1024;
/** Rules, steers and status snapshots are app-authored strings with no transcript
 *  anchor, so they are the ONLY content the manifest copies. The cap keeps a
 *  runaway injection from turning the private sidecar into a second transcript. */
const LITERAL_MAX_BYTES = 64 * 1024;
const SUMMARY_PREFIX = '[Earlier conversation summary]\n';
const DIRECTORY_MODE = 0o700;
const FILE_MODE = 0o600;

type FailureReason = 'ineligible' | 'malformed' | 'oversized' | 'missing-transcript' | 'transcript-unreadable'
  | 'transcript-advanced' | 'binding-mismatch' | 'assembly-mismatch' | 'image-mismatch'
  /** A cited picture is over the session's image limits (restoreImage's WHY). */
  | 'image-oversized';

/** Which persisted event type owns each referenceable field, and how its text is
 *  derived. One table so publish and restore can never disagree about an anchor. */
const FIELD_EVENT_TYPE = {
  'user-text': 'user-message',
  'skill-text': 'skill-invoked',
  'summary-text': 'compact-summary',
  'assistant-text': 'assistant-text',
  'reasoning-text': 'assistant-thinking',
  'tool-call': 'tool-use',
  'tool-result': 'tool-result',
} as const;

type Field = keyof typeof FIELD_EVENT_TYPE;
type TextField = 'user-text' | 'skill-text' | 'summary-text' | 'assistant-text' | 'reasoning-text';

const TEXT_FIELDS: readonly string[] = ['user-text', 'skill-text', 'summary-text', 'assistant-text', 'reasoning-text'];
const ROLES: readonly string[] = ['user', 'assistant', 'tool', 'system'];

/** The keys of OpenAI's parallel-tool-call wrapper. `input` is the ONE documented
 *  exemption to "never copy tool input": it is the wrapper's raw argument string,
 *  which @ai-sdk/openai re-emits verbatim as the wrapper call's arguments. The
 *  transcript stores only each child call's parsed input, so this string cannot be
 *  re-derived byte-exactly; dropping it would make every parallel-call turn
 *  unrestorable. It stays inside the same private 0600 sidecar as the reasoning
 *  ciphertext and nowhere else. Per-call input, tool output, text and image bytes
 *  are still never copied. See the architecture doc, "Store proposal and restore". */
const PARALLEL_TOOL_CALL: KeySpec = { itemId: true, toolCallId: true, toolName: true, input: true, index: true, count: true };

type KeySpec = true | { [key: string]: KeySpec };

/** Exactly which provider metadata each part kind may carry into the manifest.
 *  Anything else — another key under `openai`, or another provider entirely —
 *  fails the publish rather than being copied or silently dropped. */
// WHY widened (plan §1d rule 7): a restart must bring back the signatures Claude and Gemini need and
// OpenRouter's reasoning_details, not only ChatGPT's ciphertext. Each added key is the provider's own
// thinking metadata (a signature, redacted bytes, a thought signature, the details list) and nothing else;
// the store is the same private 0600 sidecar, and the checkpoint is still bound to provider + model.
const THINKING_SIGNATURES: KeySpec = {
  anthropic: { signature: true, redactedData: true },
  google: { thoughtSignature: true },
  vertex: { thoughtSignature: true },
  openrouter: { reasoning_details: true },
};
const PROVIDER_OPTIONS_ALLOWLIST: Record<'text' | 'reasoning' | 'tool-call' | 'tool-result', KeySpec> = {
  text: { openai: { itemId: true, phase: true }, google: { thoughtSignature: true }, vertex: { thoughtSignature: true } },
  reasoning: { openai: { itemId: true, reasoningEncryptedContent: true }, ...THINKING_SIGNATURES },
  'tool-call': { openai: { itemId: true, parallelToolCall: PARALLEL_TOOL_CALL }, google: { thoughtSignature: true },
    vertex: { thoughtSignature: true }, openrouter: { reasoning_details: true } },
  'tool-result': { openai: { parallelToolCall: PARALLEL_TOOL_CALL } },
};

/** Delta types SessionStore coalesces into one persisted part; their references
 *  carry a partId and must tile the whole persisted text. */
const COALESCED_TYPES = new Set(['assistant-text', 'assistant-thinking']);

/** `oversized` (2026-10-07): the live part carries one or more image notes
 *  (image-support.imageNote). Fields only — restore RECOMPUTES the sentence, so
 *  the manifest never holds prose that could drift from the writer. May coexist
 *  with `images` on a mixed content result. */
type PrunedDescriptor = { keepChars: number } | { imageCollapsed: true } | { oversized: ImageNote[] };
interface ImageDescriptor { path: string; mediaType: string; digest: string; filename?: string }

type PartDescriptor =
  | { kind: 'event'; uuid: string; field: Field; providerOptions?: unknown; images?: ImageDescriptor[]; pruned?: PrunedDescriptor }
  /** A trailing text part a user message carries for an attachment the model did
   *  not get. Fields only, recomputed through imageNote on restore. */
  | { kind: 'note'; note: ImageNote }
  | { kind: 'concat'; uuids: string[]; field: 'assistant-text' | 'reasoning-text'; providerOptions?: unknown }
  /** The ONE descriptor that cites no transcript content, because there is none to
   *  cite: an encrypted reasoning item whose summary never produced a single token.
   *  Restricted to reasoning — an empty part of any other kind still fails the publish. */
  | { kind: 'empty'; field: 'reasoning-text'; providerOptions?: unknown }
  | { kind: 'image'; path: string; mediaType: string; digest: string };

type ContentDescriptor =
  | { kind: 'literal'; value: string }
  | { kind: 'event'; uuid: string; field: TextField }
  | { kind: 'concat'; uuids: string[]; field: 'assistant-text' }
  | { kind: 'parts'; parts: PartDescriptor[] };

interface MessageDescriptor {
  role: ModelMessage['role'];
  content: ContentDescriptor;
  /** Private provenance for anchorless app-authored user literals; never provider content. */
  appGenerated?: true;
  sizing?: { reasoningTokens?: number; reasoningEstimateIncomplete: boolean };
}

/** Only a wholly replayable message may start or follow a portable cut. The
 * private sidecar can restore encrypted reasoning, pruned bytes and generated
 * literals, but none can be reconstructed from the public transcript. */
function replayableOrigin(content: ContentDescriptor): string[] | null {
  if (content.kind === 'literal') return null;
  if (content.kind === 'event' || content.kind === 'concat') {
    if (content.field === 'reasoning-text' || ('pruned' in content && content.pruned)) return null;
    return content.kind === 'event' ? [content.uuid] : [...content.uuids];
  }
  if (content.kind !== 'parts') return null;
  const uuids: string[] = [];
  for (const part of content.parts) {
    // WHY 'note': it is private reconstruction (no transcript text says it), like a pruned part.
    if (part.kind === 'empty' || part.kind === 'image' || part.kind === 'note' || part.field === 'reasoning-text' ||
        ('pruned' in part && part.pruned) ||
        (part.kind === 'event' && part.providerOptions &&
          (part.providerOptions as { openai?: { parallelToolCall?: unknown } }).openai?.parallelToolCall)) return null;
    uuids.push(...(part.kind === 'event' ? [part.uuid] : part.uuids));
  }
  return uuids.length ? uuids : null;
}

type Transformation = { kind: 'pruned' } | { kind: 'summary'; summaryEventUuid: string };

interface Manifest {
  v: 1;
  sessionId: string;
  transcriptPath: string;
  transcript: { bytes: number; digest: string };
  binding: string;
  assemblyDigest: string;
  revision: number;
  eventUuids: string[];
  messages: MessageDescriptor[];
  transformation?: Transformation;
}

interface Eligibility { v: 1; sessionId: string; revision: number; eligible: boolean; reason: string }

/** The transformation is handed back to the harness as history provenance, so only
 *  the two shapes it knows may survive a restore. */
function validTransformation(value: unknown): boolean {
  if (value === undefined) return true;
  const transformation = record(value);
  if (!transformation) return false;
  if (transformation.kind === 'pruned') return Object.keys(transformation).length === 1;
  return transformation.kind === 'summary' && typeof transformation.summaryEventUuid === 'string'
    && Object.keys(transformation).length === 2;
}

export interface AcceptedHistoryProposal {
  sessionId: string;
  transcriptPath: string;
  binding: string;
  assemblyDigest: string;
  revision: number;
  /** Delta-level references in emit order, straight from SessionStore.flushReferences. */
  references: PersistedEventReference[];
  messages: ModelMessage[];
  transformation?: Transformation;
}

export interface AcceptedHistoryStoreHooks {
  beforeRename?: () => void | Promise<void>;
  unlink?: (file: string) => void | Promise<void>;
}

export type AcceptedHistoryRestore =
  | { ok: true; messages: ModelMessage[]; messageOrigins: Array<string[] | null>; eventUuids: string[]; revision: number; transformation?: Transformation }
  | { ok: false; reason: FailureReason };

function digest(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function record(value: unknown): Record<string, any> | null {
  return value != null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : null;
}

/** Key-order-independent value equality, used only for tool-call input, which
 *  crosses a JSON round-trip on its way to the transcript. */
function canonical(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'undefined';
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
}

/** True when `part` carries no key outside `allowed`. A part we cannot fully
 *  describe must fail the publish rather than restore as an approximation. */
function onlyKeys(part: Record<string, any>, allowed: string[]): boolean {
  return Object.keys(part).every(key => allowed.includes(key));
}

/** True when every key of `value`, recursively, is named by `spec`. A `true` leaf
 *  accepts whatever value sits there; an object leaf must itself be an object. */
function withinSpec(value: unknown, spec: KeySpec): boolean {
  if (spec === true) return true;
  const object = record(value);
  if (!object) return false;
  return Object.keys(object).every(key =>
    Object.prototype.hasOwnProperty.call(spec, key) && withinSpec(object[key], spec[key]));
}

/** The `providerOptions` tail for a descriptor, or null when the part carries
 *  metadata outside its kind's allowlist — which must fail the publish, so the
 *  session falls back to a rebuilt history instead of restoring an approximation. */
function providerOptionsFor(value: unknown, kind: keyof typeof PROVIDER_OPTIONS_ALLOWLIST): { providerOptions?: unknown } | null {
  if (value === undefined) return {};
  return withinSpec(value, PROVIDER_OPTIONS_ALLOWLIST[kind]) ? { providerOptions: value } : null;
}

/**
 * Path digests for the life of ONE publish, filled ASYNCHRONOUSLY.
 *
 * WHY memoised: without it a turn carrying N image parts re-hashes every
 * attachment of every accepted user message N times.
 *
 * WHY async-filled (2026-09-24 blocking-calls B8): publish() runs at every turn
 * boundary, and the old lazy cache stat'ed and read each attachment
 * synchronously from inside the (synchronous) describe pass — every window froze
 * for those reads. The describe pass stays synchronous; a lookup it cannot
 * answer yet records the path and answers null, publish() reads the recorded
 * paths off the main thread and runs the pass again (see publish()). The last
 * pass has every path it consulted in hand, so it decides exactly what the old
 * lazy lookup decided.
 */
class DigestTable {
  private known = new Map<string, string | null>();
  /** Paths a pass asked for that are not read yet. */
  readonly missing = new Set<string>();

  readonly lookup = (file: string): string | null => {
    if (this.known.has(file)) return this.known.get(file)!;
    this.missing.add(file);
    return null;
  };

  async fill(): Promise<void> {
    const files = [...this.missing];
    this.missing.clear();
    // Sequential, not Promise.all: attachments can each be up to 10 MB, and
    // the old reader never held more than one in memory at a time either.
    for (const file of files) {
      let value: string | null;
      try { value = digest(await fs.promises.readFile(file)); } catch { value = null; }
      this.known.set(file, value);
    }
  }
}

type RawTranscript = { bytes: number; digest: string; events: Map<string, TranscriptEvent> };

/** Parse transcript lines into the uuid→event map. Returns false on a duplicate
 *  uuid (WHY: duplicate UUIDs are ambiguous persistence anchors, never a basis
 *  for faithful restore). An unparseable line is SKIPPED and parsing continues
 *  — the raw digest still fences torn/junk lines; they are not referenceable.
 *  (Review, 2026-09-16: an earlier draft stopped at the first junk line, which
 *  a crash-sealed torn record would have made permanent for that session —
 *  every later event invisible, every publish "unreferenced-history".) */
function parseTranscriptLines(text: string, events: Map<string, TranscriptEvent>): boolean {
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      // WHY the cast: an UNTRUSTED disk line — only `type`/`uuid` are checked below; every
      // payload read in this file goes through looseData() with its existing defaults (M5).
      const value = JSON.parse(line) as TranscriptEvent;
      if (value && typeof value.type === 'string' && typeof value.uuid === 'string') {
        if (events.has(value.uuid)) return false;
        events.set(value.uuid, value);
      }
    } catch { /* junk line: skipped, never referenceable */ }
  }
  return true;
}

/** Whole-file read. Serves restore(), which runs once at resume. WHY async
 *  (2026-09-24 blocking-calls B8): a long conversation's transcript is MBs, and
 *  the sync read froze every window on each Resume of a native chat. */
async function rawTranscript(file: string): Promise<RawTranscript | null | 'unreadable'> {
  let data: Buffer;
  // WHY 'unreadable' apart from null (2026-09-27): only a MISSING file (or an
  // unparseable one, below) means the checkpoint's transcript is gone. A lock or
  // EMFILE read as null made restore() DELETE a valid checkpoint over a blip.
  try { data = await fs.promises.readFile(file); } catch (err: any) { return err?.code === 'ENOENT' ? null : 'unreadable'; }
  const events = new Map<string, TranscriptEvent>();
  if (!parseTranscriptLines(data.toString('utf8'), events)) return null;
  return { bytes: data.length, digest: digest(data), events };
}

// How many bytes just before the cached boundary are kept to prove the prefix
// is still the prefix. A rewrite that changes an earlier line shifts every byte
// after it, so the bytes at the boundary differ. (A same-length rewrite more
// than this far before the boundary is undetectable by design — and no
// production writer rewrites a session file; the store only appends.)
const PREFIX_CHECK_BYTES = 4096;
// How many transcripts' parsed prefixes the reader keeps. WHY a cap (review,
// 2026-09-16): the cache lived for the app's life, one parsed event map per
// native session ever published. remove() also forgets a session's entry.
const MAX_CACHED_TRANSCRIPTS = 24;
// WHY: entry count alone lets a few long conversations retain arbitrary parsed
// history. Source bytes are a cheap budget proxy, not a claim about JS heap size.
// Keep ordinary active chats incremental: too small a cap reparses them at every reply.
const MAX_CACHED_SOURCE_BYTES = 64 * 1024 * 1024;
const MAX_CACHED_TRANSCRIPT_BYTES = 16 * 1024 * 1024;

/**
 * Reads a transcript for publish(), keeping the parsed prefix between calls.
 *
 * WHY (2026-09-16 smoothness sweep, C1): publish() runs at EVERY turn boundary
 * of every native session and used to read and JSON-parse the whole transcript
 * synchronously on the main thread — a hitch at the end of every reply that
 * grew with the conversation, and every window frozen for it. Transcripts are
 * append-only (the session store appends whole lines), so this keeps the
 * events parsed so far, the hash state through the last newline it has seen,
 * and the last few KB before that boundary; the next call reads only the bytes
 * past it. The result is what the old whole-file reader returned: `bytes` is
 * the file's size, `digest` hashes ALL its bytes (a torn tail included —
 * restore() compares against the whole file), `events` holds every parsed line.
 *
 * Anything that breaks the append-only assumption drops the cache and re-reads
 * in full: the file shrank, the bytes before the boundary no longer match (a
 * header rewrite), a duplicate uuid, or an unparseable line. All I/O is
 * fs.promises; the parse of the NEW bytes is the only main-thread work left.
 */
class IncrementalTranscriptReader {
  private cache = new Map<string, { bytes: number; hash: ReturnType<typeof createHash>; events: Map<string, TranscriptEvent>; check: Buffer }>();
  /** Test-only counters: how the reader answered. */
  readonly stats = { full: 0, incremental: 0 };

  forget(file: string): void { this.cache.delete(file); }

  async read(file: string): Promise<RawTranscript | null> {
    let handle: fs.promises.FileHandle;
    try { handle = await fs.promises.open(file, 'r'); } catch { return null; }
    try {
      const size = (await handle.stat()).size;
      const hit = this.cache.get(file);
      let from = 0;
      if (hit && size >= hit.bytes) {
        const probe = Buffer.alloc(hit.check.length);
        const { bytesRead } = await handle.read(probe, 0, probe.length, hit.bytes - probe.length);
        if (bytesRead === probe.length && probe.equals(hit.check)) from = hit.bytes;
      }
      const data = Buffer.alloc(size - from);
      if (data.length > 0) {
        const { bytesRead } = await handle.read(data, 0, data.length, from);
        if (bytesRead !== data.length) { this.cache.delete(file); return null; } // raced a truncate; next call re-reads
      }
      const base = from > 0 && hit
        ? { hash: hit.hash, events: new Map(hit.events) }
        : { hash: createHash('sha256'), events: new Map<string, TranscriptEvent>() };
      if (from > 0) this.stats.incremental++; else this.stats.full++;

      // Only whole lines are parsed and cached; a torn tail is hashed, never kept.
      const lastNewline = data.lastIndexOf(0x0a);
      const complete = lastNewline >= 0 ? data.subarray(0, lastNewline + 1) : data.subarray(0, 0);
      if (!parseTranscriptLines(complete.toString('utf8'), base.events)) { this.cache.delete(file); return null; }

      const prefixHash = base.hash.copy().update(complete);
      const fullDigest = prefixHash.copy().update(data.subarray(complete.length)).digest('hex');
      const cachedBytes = from + complete.length;
      if (cachedBytes > 0 && cachedBytes <= MAX_CACHED_TRANSCRIPT_BYTES) {
        // The check window is the last PREFIX_CHECK_BYTES of the cached prefix,
        // which may straddle the old boundary — take it from what we hold.
        const tail = Buffer.concat([hit && from > 0 ? hit.check : Buffer.alloc(0), complete]);
        this.cache.delete(file); // re-insert so Map order is least-recently-used first
        // WHY: subarray alone pins the entire cold transcript's backing buffer.
        const check = Buffer.from(tail.subarray(Math.max(0, tail.length - PREFIX_CHECK_BYTES)));
        this.cache.set(file, { bytes: cachedBytes, hash: prefixHash, events: base.events, check });
        let sourceBytes = 0;
        for (const entry of this.cache.values()) sourceBytes += entry.bytes;
        while (this.cache.size > MAX_CACHED_TRANSCRIPTS || sourceBytes > MAX_CACHED_SOURCE_BYTES) {
          const oldest = this.cache.keys().next().value!;
          sourceBytes -= this.cache.get(oldest)!.bytes;
          this.cache.delete(oldest);
        }
      } else {
        this.cache.delete(file);
      }
      return { bytes: size, digest: fullDigest, events: base.events };
    } catch {
      this.cache.delete(file);
      return null;
    } finally {
      await handle.close().catch(() => {});
    }
  }
}

/** The exact model-facing text an accepted event contributes for `field`, or null
 *  when the event is not the type that field names. */
function eventText(event: TranscriptEvent, field: TextField): string | null {
  if (event.type !== FIELD_EVENT_TYPE[field]) return null;
  switch (field) {
    case 'skill-text': {
      // Mirrors history-rebuild: a body-less skill event never entered history.
      const body = looseData(event).body;
      if (!body) return null;
      return looseData(event).args ? `${String(body)}\n\n${String(looseData(event).args)}` : String(body);
    }
    case 'summary-text': return `${SUMMARY_PREFIX}${String(looseData(event).summary ?? '')}`;
    default: return String(looseData(event).text ?? '');
  }
}

/**
 * The accepted anchor set, in first-appearance order, with per-field cursors so a
 * message can only claim anchors forward of the ones already spent. Skipping
 * ahead is allowed (a summary or a context clear drops older accepted anchors
 * from history while they stay in the accepted set); going backwards is not.
 */
class AnchorSet {
  readonly uuids: string[] = [];
  private byField = new Map<Field, Array<{ uuid: string; event: TranscriptEvent }>>();
  private cursor = new Map<Field, number>();

  /** `digestOf` comes from the publish's DigestTable — one table per publish, so
   *  attachment and tool-image lookups within a turn hash each file once, and
   *  nothing outlives it. */
  constructor(uuids: string[], private events: Map<string, TranscriptEvent>, readonly digestOf: (file: string) => string | null) {
    for (const uuid of uuids) {
      // WHY: acceptedAnchors() already proved every accepted uuid resolves to an event.
      const event = events.get(uuid)!;
      this.uuids.push(uuid);
      for (const field of Object.keys(FIELD_EVENT_TYPE) as Field[]) {
        if (FIELD_EVENT_TYPE[field] !== event.type) continue;
        const list = this.byField.get(field) ?? [];
        list.push({ uuid, event });
        this.byField.set(field, list);
      }
    }
  }

  /** N consecutive unspent anchors of `field` whose texts concatenate to `target`,
   *  N bounded by `maxAnchors`. The cursor advances ONLY for a run this returns —
   *  a caller that can accept single anchors only must say so here, because a run it
   *  rejects afterwards would otherwise have spent anchors a later message needs. */
  matchText(field: TextField, target: string, maxAnchors = Number.MAX_SAFE_INTEGER): string[] | null {
    const run = this.findRun(field, target, maxAnchors);
    if (run) this.cursor.set(field, run.end + 1);
    return run?.uuids ?? null;
  }

  /** Whether any run of unspent anchors reproduces `target`, spending nothing. */
  hasTextMatch(field: TextField, target: string): boolean {
    return this.findRun(field, target, Number.MAX_SAFE_INTEGER) !== null;
  }

  private findRun(field: TextField, target: string, maxAnchors: number): { uuids: string[]; end: number } | null {
    const list = this.byField.get(field) ?? [];
    for (let start = this.cursor.get(field) ?? 0; start < list.length; start++) {
      let accumulated = '';
      const uuids: string[] = [];
      for (let end = start; end < list.length && uuids.length < maxAnchors; end++) {
        const text = eventText(list[end].event, field);
        if (text === null) break;
        accumulated += text;
        uuids.push(list[end].uuid);
        if (accumulated === target) return { uuids, end };
        if (accumulated.length >= target.length) break;
      }
    }
    return null;
  }

  /** The next unspent anchor of `field` satisfying `predicate`. */
  matchEvent(field: Field, predicate: (event: TranscriptEvent) => boolean): { uuid: string; event: TranscriptEvent } | null {
    const list = this.byField.get(field) ?? [];
    for (let i = this.cursor.get(field) ?? 0; i < list.length; i++) {
      if (!predicate(list[i].event)) continue;
      this.cursor.set(field, i + 1);
      return list[i];
    }
    return null;
  }

  /** An accepted user-message whose attachments include a file with these bytes.
   *  Attachments are not claimed: the message's text part already claimed the event. */
  findAttachment(wanted: string): string | null {
    for (const uuid of this.uuids) {
      const event = this.events.get(uuid);
      if (event?.type !== 'user-message') continue;
      // WHY modelAttachments first: the model was sent the PREPARED copy where one
      // was made (history-rebuild reads the same list), so its bytes match that
      // path, never the oversized original the picker named. The stored path is
      // whatever matched, so a derivative restores by its own path.
      const data = looseData(event);
      const candidates = Array.isArray(data.modelAttachments) ? data.modelAttachments
        : Array.isArray(data.attachments) ? data.attachments : null;
      if (!candidates) continue;
      for (const candidate of candidates as string[]) {
        if (this.digestOf(candidate) === wanted) return candidate;
      }
    }
    return null;
  }
}

/**
 * Collapse delta-level references onto persisted anchors. A coalesced part must be
 * tiled by its references — contiguous, gapless, ending exactly at the persisted
 * text length — or some of the part's text was never accepted and the whole
 * proposal is unreferenceable. Every other event carries exactly one reference.
 */
function acceptedAnchors(references: PersistedEventReference[], events: Map<string, TranscriptEvent>): string[] | null {
  const order: string[] = [];
  const groups = new Map<string, PersistedEventReference[]>();
  for (const reference of references) {
    if (!reference || typeof reference.anchorUuid !== 'string') return null;
    const event = events.get(reference.anchorUuid);
    if (!event || event.type !== reference.type) return null;
    const group = groups.get(reference.anchorUuid);
    if (group) group.push(reference);
    else { groups.set(reference.anchorUuid, [reference]); order.push(reference.anchorUuid); }
  }
  for (const uuid of order) {
    const group = groups.get(uuid)!;
    const event = events.get(uuid)!;
    const coalesced = group.length > 1 || (COALESCED_TYPES.has(event.type) && group[0].partId !== undefined);
    if (!coalesced) { if (group.length !== 1) return null; continue; }
    if (!COALESCED_TYPES.has(event.type)) return null;
    const length = String(looseData(event).text ?? '').length;
    const sorted = [...group].sort((a, b) => a.start - b.start);
    let at = 0;
    for (const reference of sorted) {
      if (reference.start !== at || reference.end < reference.start) return null;
      at = reference.end;
    }
    if (at !== length) return null;
  }
  return order;
}

export class AcceptedHistoryStore {
  private readonly dir: string;
  private chains = new Map<string, Promise<unknown>>();
  private revisions = new Map<string, number>();
  private disabled = new Set<string>();
  /** One reader per store: its cache is the parsed prefix of each session's transcript. */
  readonly reader = new IncrementalTranscriptReader();
  /** Which transcript each session last published from, so remove() can forget it. */
  private transcriptBySession = new Map<string, string>();

  constructor(userDataRoot: string, private hooks: AcceptedHistoryStoreHooks = {}) {
    // WHY: continuation is profile-private Electron state, never the syncable NativeHome tree.
    this.dir = path.join(userDataRoot, 'private-continuation');
  }

  manifestPath(sessionId: string): string { return path.join(this.dir, `${encodeURIComponent(sessionId)}.manifest.json`); }
  private eligibilityPath(sessionId: string): string { return path.join(this.dir, `${encodeURIComponent(sessionId)}.eligibility.json`); }

  currentRevision(sessionId: string): number {
    const memory = this.revisions.get(sessionId);
    if (memory !== undefined) return memory;
    const value = this.readBoundedJson(this.eligibilityPath(sessionId)) as Eligibility | null;
    const revision = value?.v === VERSION && value.sessionId === sessionId && Number.isSafeInteger(value.revision) ? value.revision : 0;
    this.revisions.set(sessionId, revision);
    return revision;
  }

  async invalidate(sessionId: string, reason: string): Promise<number> {
    const revision = this.currentRevision(sessionId) + 1;
    // Fence synchronously in memory before the first await so late publishers lose immediately.
    this.revisions.set(sessionId, revision);
    try {
      await this.enqueue(sessionId, () => this.atomicWrite(this.eligibilityPath(sessionId), JSON.stringify({ v: VERSION, sessionId, revision, eligible: false, reason } satisfies Eligibility)));
    } catch {
      // Total storage failure cannot be called durable. Disable publication for this activation.
      this.disabled.add(sessionId);
    }
    return revision;
  }

  async publish(proposal: AcceptedHistoryProposal): Promise<{ ok: true } | { ok: false; reason: 'stale-generation' | 'oversized' | 'write-failed' | 'unreferenced-history' }> {
    return this.enqueue(proposal.sessionId, async () => {
      if (this.disabled.has(proposal.sessionId) || proposal.revision !== this.currentRevision(proposal.sessionId)) return { ok: false, reason: 'stale-generation' } as const;
      let json: string;
      try {
        this.transcriptBySession.set(proposal.sessionId, proposal.transcriptPath);
        const raw = await this.reader.read(proposal.transcriptPath);
        if (!raw) return { ok: false, reason: 'unreferenced-history' } as const;
        const allAccepted = acceptedAnchors(proposal.references, raw.events);
        if (!allAccepted) return { ok: false, reason: 'unreferenced-history' } as const;
        let eventUuids = allAccepted;
        if (proposal.transformation?.kind === 'summary') {
          const marker = raw.events.get(proposal.transformation.summaryEventUuid);
          const record = (marker && looseData(marker).compactionRecord);
          const chronological = [...raw.events.keys()];
          const summary = chronological.indexOf(proposal.transformation.summaryEventUuid);
          if (!marker || summary < 0) return { ok: false, reason: 'unreferenced-history' } as const;
          if (record?.v === 1) {
            // WHY: a pre-summary user may say the exact same thing as the
            // retained user. Never spend that retired anchor just because its
            // text matches first in the JSONL.
            const from = chronological.indexOf(record.resumeFrom?.anchorUuid);
            if (from < 0 || summary <= from) return { ok: false, reason: 'unreferenced-history' } as const;
            const retained = new Set(chronological.slice(from));
            eventUuids = allAccepted.filter(uuid => retained.has(uuid));
          } else {
            // Legacy markers have no resumeFrom, so no pre-marker tail can be
            // certified. An accepted UUID before this summary makes its next
            // private publication ineligible rather than misattribute repeats.
            const retired = new Set(chronological.slice(0, summary));
            if (allAccepted.some(uuid => retired.has(uuid))) return { ok: false, reason: 'unreferenced-history' } as const;
            eventUuids = allAccepted.filter(uuid => !retired.has(uuid));
          }
        }
        // Describe, then read any attachment/tool-image the pass needed but the
        // table did not hold yet, and describe again (DigestTable's WHY). Each
        // round reads at least one new path from a finite set, so it ends; the
        // round with nothing missing is the answer.
        const digests = new DigestTable();
        let messages: MessageDescriptor[] | null;
        for (;;) {
          messages = describeMessages(proposal.messages, new AnchorSet(eventUuids, raw.events, digests.lookup));
          if (digests.missing.size === 0) break;
          await digests.fill();
        }
        if (!messages) return { ok: false, reason: 'unreferenced-history' } as const;
        const manifest: Manifest = {
          v: VERSION, sessionId: proposal.sessionId, transcriptPath: proposal.transcriptPath,
          transcript: { bytes: raw.bytes, digest: raw.digest }, binding: proposal.binding,
          assemblyDigest: proposal.assemblyDigest, revision: proposal.revision,
          eventUuids, messages,
          ...(proposal.transformation ? { transformation: proposal.transformation } : {}),
        };
        json = JSON.stringify(manifest);
      } catch {
        // WHY: publish runs on the session's append chain, so a rejection here would
        // poison unrelated session work. An unexpected message shape is exactly the
        // "cannot describe this history" case, and reports as that.
        return { ok: false, reason: 'unreferenced-history' } as const;
      }
      if (Buffer.byteLength(json) > ACCEPTED_HISTORY_MAX_BYTES) return { ok: false, reason: 'oversized' } as const;
      try {
        await this.atomicWrite(this.manifestPath(proposal.sessionId), json);
        // Recheck after writing the immutable proposal and immediately before eligibility publication.
        if (proposal.revision !== this.currentRevision(proposal.sessionId)) return { ok: false, reason: 'stale-generation' } as const;
        await this.atomicWrite(this.eligibilityPath(proposal.sessionId), JSON.stringify({ v: VERSION, sessionId: proposal.sessionId, revision: proposal.revision, eligible: true, reason: 'published' } satisfies Eligibility));
        return { ok: true } as const;
      } catch {
        return { ok: false, reason: 'write-failed' } as const;
      }
    });
  }

  /** WHY async and on the session's chain (2026-09-24 blocking-calls B8): the
   *  reads below (fence, manifest, the whole transcript, every image) ran
   *  synchronously on each Resume of a native chat and froze every window.
   *  Now that they yield, running them on the same per-session chain as
   *  publish()/invalidate() keeps the answer a consistent snapshot — a publish
   *  can no longer land between reading the fence and reading the manifest. */
  /** `imageLimits`: the session's provider limits; a cited picture over them
   *  fails the restore with `image-oversized` (restoreImage's WHY). */
  restore(input: { sessionId: string; transcriptPath: string; binding: string; assemblyDigest: string; imageLimits?: ImageLimits }): Promise<AcceptedHistoryRestore> {
    return this.enqueue(input.sessionId, () => this.restoreNow(input));
  }

  private async restoreNow(input: { sessionId: string; transcriptPath: string; binding: string; assemblyDigest: string; imageLimits?: ImageLimits }): Promise<AcceptedHistoryRestore> {
    const eligibility = await this.readBoundedJsonAsync(this.eligibilityPath(input.sessionId)) as Eligibility | null;
    if (!eligibility || eligibility.v !== VERSION || eligibility.sessionId !== input.sessionId || !eligibility.eligible) return { ok: false, reason: 'ineligible' };
    const file = this.manifestPath(input.sessionId);
    let stat: fs.Stats;
    try { stat = await fs.promises.stat(file); } catch { return { ok: false, reason: 'ineligible' }; }
    if (stat.size > ACCEPTED_HISTORY_MAX_BYTES) return { ok: false, reason: 'oversized' };
    const manifest = await this.readBoundedJsonAsync(file) as Manifest | null;
    if (!manifest || manifest.v !== VERSION || manifest.sessionId !== input.sessionId || manifest.revision !== eligibility.revision
      || !Array.isArray(manifest.messages) || !Array.isArray(manifest.eventUuids)
      || !validTransformation(manifest.transformation)) return { ok: false, reason: 'malformed' };
    if (manifest.binding !== input.binding) return { ok: false, reason: 'binding-mismatch' };
    if (manifest.assemblyDigest !== input.assemblyDigest) return { ok: false, reason: 'assembly-mismatch' };
    if (path.resolve(manifest.transcriptPath) !== path.resolve(input.transcriptPath)) return { ok: false, reason: 'missing-transcript' };
    const raw = await rawTranscript(input.transcriptPath);
    if (raw === 'unreadable') return { ok: false, reason: 'transcript-unreadable' };
    if (!raw) { void this.remove(input.sessionId); return { ok: false, reason: 'missing-transcript' }; }
    if (raw.bytes !== manifest.transcript.bytes || raw.digest !== manifest.transcript.digest) return { ok: false, reason: 'transcript-advanced' };
    const accepted = new Set(manifest.eventUuids);
    const messages: ModelMessage[] = [];
    const messageOrigins: Array<string[] | null> = [];
    for (const descriptor of manifest.messages) {
      // WHY: the role goes straight into a ModelMessage the provider will send, so an
      // unrecognised one is a corrupt manifest, not something to pass through.
      if (!record(descriptor) || !ROLES.includes(descriptor.role) ||
        (descriptor.appGenerated !== undefined && (descriptor.appGenerated !== true || descriptor.role !== 'user' || descriptor.content?.kind !== 'literal'))) return { ok: false, reason: 'malformed' };
      const content = await restoreContent(descriptor?.content, raw.events, accepted, input.imageLimits);
      if ('reason' in content) return { ok: false, reason: content.reason };
      const message = { role: descriptor.role, content: content.value } as ModelMessage;
      // A transcript reference proves origin; text that merely LOOKS like a
      // summary or skill body does not. Anchorless literals need the provenance
      // recorded at publish time, not a guess based on their text.
      if (message.role === 'user' && (descriptor.appGenerated === true || (descriptor.content?.kind === 'event' &&
        (descriptor.content.field === 'skill-text' || descriptor.content.field === 'summary-text' ||
          (descriptor.content.field === 'user-text' && Boolean((raw.events.get(descriptor.content.uuid) && looseData(raw.events.get(descriptor.content.uuid)!).injected))))))) {
        markAppGenerated(message);
      }
      if (descriptor.sizing) restoreContinuationSizing(message, descriptor.sizing);
      messages.push(message);
      // restoreContent proved the descriptors against the accepted transcript;
      // an unsupported/private part still makes this message uncuttable.
      messageOrigins.push(replayableOrigin(descriptor.content));
    }
    return {
      ok: true, messages, messageOrigins, eventUuids: [...manifest.eventUuids], revision: manifest.revision,
      ...(manifest.transformation ? { transformation: manifest.transformation } : {}),
    };
  }

  /** Release runtime-only history after the host has stopped its publisher. */
  releaseSession(sessionId: string): Promise<void> {
    // WHY: forgetting before a queued publish finishes lets that publish refill
    // the cache after teardown. Keep durable manifests/fences and revision safety.
    return this.enqueue(sessionId, async () => {
      const transcript = this.transcriptBySession.get(sessionId);
      if (transcript) this.reader.forget(transcript);
      this.transcriptBySession.delete(sessionId);
    });
  }

  async remove(sessionId: string): Promise<{ ok: true } | { ok: false; reason: 'unlink-failed' }> {
    const transcript = this.transcriptBySession.get(sessionId);
    if (transcript) { this.reader.forget(transcript); this.transcriptBySession.delete(sessionId); }
    await this.invalidate(sessionId, 'deleted');
    const unlink = this.hooks.unlink ?? ((file: string) => fs.promises.unlink(file));
    const drop = async (file: string): Promise<boolean> => {
      try { await unlink(file); return true; }
      catch (error: any) { return error?.code === 'ENOENT'; }
    };
    // WHY: the fence outlives the checkpoint it fenced otherwise. invalidate() just
    // rewrote it, so leaving it behind strands a file for a session that no longer has
    // one — and cleanupOrphans would have to sweep what remove() should never leave.
    // Manifest first: an eligibility file without a manifest is refused on restore,
    // whereas a manifest without a fence is what a torn removal must never leave.
    const manifest = await drop(this.manifestPath(sessionId));
    const eligibility = await drop(this.eligibilityPath(sessionId));
    return manifest && eligibility ? { ok: true } : { ok: false, reason: 'unlink-failed' };
  }

  async cleanupOrphans(): Promise<void> {
    let files: string[];
    try { files = fs.readdirSync(this.dir); } catch { return; }
    // WHY: a name this store did not write (or a torn temp file) makes
    // decodeURIComponent THROW, and one such entry used to abandon the whole sweep at
    // whatever position readdir handed it — every orphan after it survived forever.
    const sessionIdOf = (name: string, suffix: string): string | null => {
      try { return decodeURIComponent(name.slice(0, -suffix.length)); } catch { return null; }
    };
    for (const name of files.filter(name => name.endsWith('.manifest.json'))) {
      const manifest = await this.readBoundedJsonAsync(path.join(this.dir, name)) as Manifest | null;
      if (manifest && typeof manifest.transcriptPath === 'string' && fs.existsSync(manifest.transcriptPath)) continue;
      const sessionId = sessionIdOf(name, '.manifest.json');
      if (sessionId !== null) await this.remove(sessionId);
    }
    // WHY: a crash between the fence and the manifest write leaves an eligibility file
    // with nothing to make eligible. Restore already refuses it, but nothing ever
    // deleted it, so the private directory grew one dead fence per lost checkpoint.
    for (const name of files.filter(name => name.endsWith('.eligibility.json'))) {
      const sessionId = sessionIdOf(name, '.eligibility.json');
      if (sessionId === null || fs.existsSync(this.manifestPath(sessionId))) continue;
      await this.remove(sessionId);
    }
  }

  /** Sync on purpose: only currentRevision() uses it, once per session (then
   *  memoised), and invalidate() must fence in memory before its first await. */
  private readBoundedJson(file: string): unknown | null {
    try {
      const stat = fs.statSync(file);
      if (stat.size > ACCEPTED_HISTORY_MAX_BYTES) return null;
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch { return null; }
  }

  /** readBoundedJson's async twin (same bound, same null-on-anything) for
   *  restore() and the orphan sweep — 2026-09-24 blocking-calls B8. */
  private async readBoundedJsonAsync(file: string): Promise<unknown | null> {
    try {
      const stat = await fs.promises.stat(file);
      if (stat.size > ACCEPTED_HISTORY_MAX_BYTES) return null;
      return JSON.parse(await fs.promises.readFile(file, 'utf8'));
    } catch { return null; }
  }

  private enqueue<T>(sessionId: string, work: () => Promise<T>): Promise<T> {
    const prior = this.chains.get(sessionId) ?? Promise.resolve();
    const next = prior.catch(() => undefined).then(work);
    this.chains.set(sessionId, next);
    // WHY: cleanup must not create a second rejected promise when the work itself
    // fails; callers observe the original `next`, while this branch is swallowed.
    void next.then(
      () => { if (this.chains.get(sessionId) === next) this.chains.delete(sessionId); },
      () => { if (this.chains.get(sessionId) === next) this.chains.delete(sessionId); },
    );
    return next;
  }

  private async atomicWrite(file: string, text: string): Promise<void> {
    // fs.promises, not the Sync twins (2026-09-16 C1): this runs twice per turn boundary.
    await fs.promises.mkdir(this.dir, { recursive: true, mode: DIRECTORY_MODE });
    await fs.promises.chmod(this.dir, DIRECTORY_MODE);
    const temp = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
    // WHY: if the write or rename fails (disk full, file locked by antivirus), the
    // temp copy used to stay behind forever (up to 16 MiB each turn). Delete it on
    // failure, then still report the original error to the caller.
    try {
      await fs.promises.writeFile(temp, text, { encoding: 'utf8', mode: FILE_MODE });
      await this.hooks.beforeRename?.();
      await fs.promises.rename(temp, file);
    } catch (err) {
      // benign: cleanup is best effort; the original error is still thrown just below.
      await fs.promises.rm(temp, { force: true }).catch(() => undefined);
      throw err;
    }
    await fs.promises.chmod(file, FILE_MODE);
  }
}

// ---------------------------------------------------------------------------
// Publish side: ModelMessage[] -> descriptors that cite accepted anchors only.
// ---------------------------------------------------------------------------

/** `event` for a single anchor, `concat` for a run of them. */
function textDescriptor(uuids: string[], field: 'assistant-text' | 'reasoning-text', options: { providerOptions?: unknown }): PartDescriptor {
  return uuids.length === 1
    ? { kind: 'event', uuid: uuids[0], field, ...options }
    : { kind: 'concat', uuids, field, ...options };
}

/** How a live tool-result part relates to its persisted event text: unchanged,
 *  pruned, image-collapsed, or image-bearing. Null when it is none of those, in
 *  which case the part cannot be rebuilt exactly and the publish must fail. */
function describeToolResult(part: Record<string, any>, event: TranscriptEvent, digestOf: (file: string) => string | null): { images?: ImageDescriptor[]; pruned?: PrunedDescriptor } | null {
  const text = String(looseData(event).toolResult ?? '');
  const paths = Array.isArray(looseData(event).images) ? looseData(event).images! : [];
  const output = record(part.output);
  if (!output) return null;

  if (output.type === 'text' && typeof output.value === 'string' && onlyKeys(output, ['type', 'value'])) {
    if (output.value === text) return {};
    const keepChars = prunedKeepChars(text, output.value);
    if (keepChars !== null) return { pruned: { keepChars } };
    if (output.value === imageCollapsedToolResultText(text, part.toolName)) return { pruned: { imageCollapsed: true } };
    // WHY: every image the tool delivered was over the session's limits, so the
    // live driver (and history-rebuild) appended a note per picture to the text.
    const oversized = describeImageNotes(text, output.value);
    if (oversized) return { pruned: { oversized } };
    return null;
  }

  if (output.type !== 'content' || !Array.isArray(output.value) || !onlyKeys(output, ['type', 'value'])) return null;
  const [first, ...files] = output.value as any[];
  if (!record(first) || first.type !== 'text' || typeof first.text !== 'string' || !onlyKeys(first, ['type', 'text'])) return null;
  // WHY: a MIXED result — a fitting sibling delivered beside a picture that
  // collapsed to its note — carries the notes on the leading text part. Either the
  // text is the event text exactly, or it is that text plus notes that recompute.
  const oversized = first.text === text ? null : describeImageNotes(text, first.text);
  if (first.text !== text && !oversized) return null;
  const images: ImageDescriptor[] = [];
  let scan = 0;
  for (const file of files) {
    if (!record(file) || file.type !== 'file' || typeof file.mediaType !== 'string'
      || !onlyKeys(file, ['type', 'mediaType', 'data', 'filename'])) return null;
    const payload = record(file.data);
    if (!payload || payload.type !== 'data' || !Buffer.isBuffer(payload.data) || !onlyKeys(payload, ['type', 'data'])) return null;
    // WHY: the manifest stores the digest of the bytes the model actually saw, so a
    // file edited between publish and restore is refused rather than smuggled in.
    const wanted = digest(payload.data);
    let found: string | null = null;
    while (scan < paths.length) {
      const candidate = paths[scan++];
      if (digestOf(candidate) === wanted) { found = candidate; break; }
    }
    if (!found) return null;
    images.push({ path: found, mediaType: file.mediaType, digest: wanted, ...(file.filename !== undefined ? { filename: String(file.filename) } : {}) });
  }
  // WHY images are still required: restore rebuilds a `content` output only from
  // images; notes alone come back as a `text` output, so describing a file-less
  // content result here would restore a DIFFERENT shape than the model was sent.
  return images.length ? { images, ...(oversized ? { pruned: { oversized } } : {}) } : null;
}

/** `value` must be `text` followed by '\n'-separated notes that recompute to it exactly.
 *  WHY recompute rather than trust the parse: the manifest keeps only fields, so a
 *  value the writer could not have produced (extra text, a drifted sentence) must
 *  fail the publish instead of restoring as something different. */
function describeImageNotes(text: string, value: string): ImageNote[] | null {
  if (!value.startsWith(text) || value.length <= text.length) return null;
  const lines = value.slice(text.length).split('\n');
  if (lines[0] !== '') return null;
  const notes = lines.slice(1).map(parseImageNote);
  if (!notes.length || notes.some(n => n === null)) return null;
  const recomputed = text + notes.map(n => `\n${imageNote(n!)}`).join('');
  return recomputed === value ? (notes as ImageNote[]) : null;
}

/** Recover the prune keep-length from a trailer'd value, verified by recomputation.
 *  The trailer's own length depends on the digit count of the elided char count, so
 *  each plausible digit count is tried rather than parsing the sentence. */
function prunedKeepChars(text: string, value: string): number | null {
  const trailerBase = prunedToolResultText('', 0).length - 1;   // trailer length minus the '0'
  for (let digits = 1; digits <= 12; digits++) {
    const keepChars = value.length - (trailerBase + digits);
    if (keepChars < 0 || keepChars > text.length) continue;
    if (String(text.length - keepChars).length !== digits) continue;
    if (prunedToolResultText(text, keepChars) === value) return keepChars;
  }
  return null;
}

function describeParts(message: ModelMessage, anchors: AnchorSet): PartDescriptor[] | null {
  const parts: PartDescriptor[] = [];
  for (const raw of message.content as any[]) {
    const part = record(raw);
    if (!part) return null;

    if (part.type === 'text' || part.type === 'reasoning') {
      if (typeof part.text !== 'string' || !onlyKeys(part, ['type', 'text', 'providerOptions'])) return null;
      const options = providerOptionsFor(part.providerOptions, part.type);
      if (!options) return null;
      const field: TextField = part.type === 'reasoning' ? 'reasoning-text' : message.role === 'user' ? 'user-text' : 'assistant-text';
      if (part.type === 'reasoning' && part.text === '') {
        // WHY: @ai-sdk/openai opens a reasoning part for an encrypted item even when no
        // summary token ever arrives, and `ai` keeps that text:'' part in the response
        // message. No run of anchors can reproduce an empty target, so without this the
        // whole turn — ciphertext included — is unpublishable forever. Nothing is copied:
        // the descriptor carries only the allowlisted provider metadata.
        parts.push({ kind: 'empty', field: 'reasoning-text', ...options });
        continue;
      }
      if (field === 'user-text') {
        // WHY: user text has no concat descriptor, so only a single-anchor run may be
        // claimed — asking for one keeps a rejected longer run from spending anchors.
        const uuids = anchors.matchText(field, part.text, 1);
        if (!uuids) {
          // WHY: a user message carries a trailing note per attachment the model
          // did not get (harness-session imagePartsFor / history-rebuild). It has
          // no anchor of its own; store its fields, never the sentence. No
          // providerOptions: the writers never attach any to a note.
          const note = !part.providerOptions ? parseImageNote(part.text) : null;
          if (note && imageNote(note) === part.text) { parts.push({ kind: 'note', note }); continue; }
          return null;
        }
        parts.push({ kind: 'event', uuid: uuids[0], field, ...options });
      } else {
        const uuids = anchors.matchText(field, part.text);
        if (!uuids) return null;
        parts.push(textDescriptor(uuids, field, options));
      }
      continue;
    }

    if (part.type === 'tool-call') {
      if (!onlyKeys(part, ['type', 'toolCallId', 'toolName', 'input', 'providerOptions'])) return null;
      const options = providerOptionsFor(part.providerOptions, 'tool-call');
      if (!options) return null;
      const match = anchors.matchEvent('tool-call', event => String(looseData(event).toolUseId ?? '') === part.toolCallId
        && String(looseData(event).toolName ?? '') === part.toolName
        && canonical(looseData(event).toolInput ?? {}) === canonical(part.input ?? {}));
      if (!match) return null;
      parts.push({ kind: 'event', uuid: match.uuid, field: 'tool-call', ...options });
      continue;
    }

    if (part.type === 'tool-result') {
      if (typeof part.toolName !== 'string' || !onlyKeys(part, ['type', 'toolCallId', 'toolName', 'output', 'providerOptions'])) return null;
      const options = providerOptionsFor(part.providerOptions, 'tool-result');
      if (!options) return null;
      let described: { images?: ImageDescriptor[]; pruned?: PrunedDescriptor } | null = null;
      const match = anchors.matchEvent('tool-result', event => {
        // WHY: the shape check IS the match test — a tool-result whose output no
        // longer relates to its event text must not claim that anchor. The result
        // is kept rather than recomputed so images are digested once.
        described = null;
        if (String(looseData(event).toolUseId ?? '') !== part.toolCallId || String(looseData(event).toolName ?? '') !== part.toolName) return false;
        described = describeToolResult(part, event, anchors.digestOf);
        return described !== null;
      });
      if (!match || !described) return null;
      parts.push({
        kind: 'event', uuid: match.uuid, field: 'tool-result', ...options,
        ...(described as { images?: ImageDescriptor[]; pruned?: PrunedDescriptor }),
      });
      continue;
    }

    // User attachment: bytes live on disk under a path an accepted user-message named.
    if (part.type === 'file' && Buffer.isBuffer(part.data) && typeof part.mediaType === 'string'
      && onlyKeys(part, ['type', 'mediaType', 'data'])) {
      const wanted = digest(part.data);
      const found = anchors.findAttachment(wanted);
      if (!found) return null;
      parts.push({ kind: 'image', path: found, mediaType: part.mediaType, digest: wanted });
      continue;
    }
    return null;
  }
  return parts;
}

function describeMessages(messages: ModelMessage[], anchors: AnchorSet): MessageDescriptor[] | null {
  const out: MessageDescriptor[] = [];
  for (const message of messages) {
    const sizing = durableContinuationSizing(message);
    const tail = sizing ? { sizing } : {};

    if (typeof message.content === 'string') {
      const content = describeString(message, anchors);
      if (!content) return null;
      // WHY: no transcript anchor proves an injected rule's origin. Persist only
      // its boolean provenance in the private sidecar; the symbol stays off-wire.
      out.push({ role: message.role, content, ...(content.kind === 'literal' && isAppGenerated(message) ? { appGenerated: true as const } : {}), ...tail });
      continue;
    }
    if (!Array.isArray(message.content)) return null;
    const parts = describeParts(message, anchors);
    if (!parts) return null;
    out.push({ role: message.role, content: { kind: 'parts', parts }, ...tail });
  }
  return out;
}

function describeString(message: ModelMessage, anchors: AnchorSet): ContentDescriptor | null {
  const text = message.content as string;
  if (message.role === 'assistant') {
    // An interrupted partial. Never a literal: assistant text always has anchors.
    const uuids = anchors.matchText('assistant-text', text);
    if (!uuids) return null;
    return uuids.length === 1 ? { kind: 'event', uuid: uuids[0], field: 'assistant-text' } : { kind: 'concat', uuids, field: 'assistant-text' };
  }
  if (message.role !== 'user') return null;
  // WHY: origin, not identical bytes, determines whether an app-authored
  // message can claim an anchor. Skills, summaries and injected user events
  // really are persisted; an anchorless rule must never spend a human event.
  if (isAppGenerated(message)) {
    const injected = anchors.matchEvent('user-text', event => Boolean(looseData(event).injected) && eventText(event, 'user-text') === text);
    if (injected) return { kind: 'event', uuid: injected.uuid, field: 'user-text' };
    for (const field of ['skill-text', 'summary-text'] as const) {
      const uuids = anchors.matchText(field, text, 1);
      if (uuids) return { kind: 'event', uuid: uuids[0], field };
    }
    return Buffer.byteLength(text) <= LITERAL_MAX_BYTES ? { kind: 'literal', value: text } : null;
  }
  for (const field of ['user-text', 'skill-text', 'summary-text'] as const) {
    // Only a single anchor is describable here, and asking for one leaves the cursor
    // untouched when a longer run would have matched.
    const uuids = anchors.matchText(field, text, 1);
    if (uuids) return { kind: 'event', uuid: uuids[0], field };
  }
  // WHY: text that a run of anchors reproduces IS transcript content — copying it as a
  // literal would put real user text in the private sidecar, so it fails the publish.
  for (const field of ['user-text', 'skill-text', 'summary-text'] as const) {
    if (anchors.hasTextMatch(field, text)) return null;
  }
  // WHY: rules, steers and status snapshots are injected by the app and have no
  // transcript anchor to point at, so they are copied — bounded, and user-role only.
  if (Buffer.byteLength(text) > LITERAL_MAX_BYTES) return null;
  return { kind: 'literal', value: text };
}

// ---------------------------------------------------------------------------
// Restore side: descriptors -> the exact ModelMessage content published.
// ---------------------------------------------------------------------------

type Resolved = { value: any } | { reason: FailureReason };

function acceptedEvent(uuid: unknown, events: Map<string, TranscriptEvent>, accepted: Set<string>): TranscriptEvent | null {
  return typeof uuid === 'string' && accepted.has(uuid) ? events.get(uuid) ?? null : null;
}

function isTextField(value: unknown): value is TextField {
  return typeof value === 'string' && TEXT_FIELDS.includes(value);
}

function concatText(uuids: unknown, field: TextField, events: Map<string, TranscriptEvent>, accepted: Set<string>): string | null {
  if (!isTextField(field) || !Array.isArray(uuids) || uuids.length === 0) return null;
  let text = '';
  for (const uuid of uuids) {
    const event = acceptedEvent(uuid, events, accepted);
    const value = event && eventText(event, field);
    if (value === null || value === undefined) return null;
    text += value;
  }
  return text;
}

/** WHY async (2026-09-24 blocking-calls B8): up to 10 MB per image, read on
 *  each Resume of a native chat that saw images. */
async function restoreImage(image: ImageDescriptor, limits?: ImageLimits): Promise<Buffer | 'oversized' | null> {
  let data: Buffer;
  try { data = await fs.promises.readFile(image.path); } catch { return null; }
  if (digest(data) !== image.digest) return null;
  // WHY: a checkpoint published before the pixel gate existed can cite a picture
  // the session's provider rejects. Refusing (not silently dropping) makes the
  // host fall back to the gated rebuild, which writes the honest note instead —
  // the deliberate durability path for old sessions.
  const dims = imageDimensions(data);
  if (limits && dims && !withinImageLimits(dims, limits)) return 'oversized';
  return data;
}

const NOTE_REASONS: readonly string[] = ['missing', 'too-many-bytes', 'undeliverable', 'prepare-failed', 'over-count'];

/** WHY: a note's fields go straight into text the provider will read, so a field
 *  imageNote could not have been called with is a corrupt manifest. */
function validNote(value: unknown): value is ImageNote {
  const note = record(value);
  if (!note || typeof note.label !== 'string' || note.label === '') return false;
  if (note.kind === 'oversized') {
    return Number.isSafeInteger(note.width) && Number.isSafeInteger(note.height) && onlyKeys(note, ['kind', 'label', 'width', 'height']);
  }
  // A composer picture the model got as a smaller prepared copy (image-history userAttachmentParts).
  if (note.kind === 'downscaled') {
    return [note.width, note.height, note.shownWidth, note.shownHeight].every(Number.isSafeInteger)
      && onlyKeys(note, ['kind', 'label', 'width', 'height', 'shownWidth', 'shownHeight']);
  }
  return note.kind === 'unavailable' && NOTE_REASONS.includes(note.reason)
    && (note.detail === undefined || (note.reason === 'prepare-failed' && typeof note.detail === 'string'))
    && onlyKeys(note, ['kind', 'label', 'reason', 'detail']);
}

async function restorePart(raw: PartDescriptor, events: Map<string, TranscriptEvent>, accepted: Set<string>, limits?: ImageLimits): Promise<Resolved> {
  if (!record(raw)) return { reason: 'malformed' };
  const part = raw as PartDescriptor;
  if (part.kind === 'image') {
    const data = await restoreImage(part, limits);
    if (data === 'oversized') return { reason: 'image-oversized' };
    if (!data) return { reason: 'image-mismatch' };
    return { value: { type: 'file', mediaType: part.mediaType, data } };
  }
  if (part.kind === 'note') {
    // Recomputed from fields: the manifest never holds the sentence.
    return validNote(part.note) ? { value: { type: 'text', text: imageNote(part.note) } } : { reason: 'malformed' };
  }
  if (part.kind === 'concat') {
    const text = concatText(part.uuids, part.field, events, accepted);
    if (text === null) return { reason: 'malformed' };
    return { value: { type: part.field === 'reasoning-text' ? 'reasoning' : 'text', text, ...(part.providerOptions !== undefined ? { providerOptions: part.providerOptions } : {}) } };
  }
  if (part.kind === 'empty') {
    // WHY: only reasoning is publishable with empty text, so only reasoning may restore
    // from an anchorless descriptor — anything else here is a corrupt manifest.
    if (part.field !== 'reasoning-text') return { reason: 'malformed' };
    return { value: { type: 'reasoning', text: '', ...(part.providerOptions !== undefined ? { providerOptions: part.providerOptions } : {}) } };
  }
  if (part.kind !== 'event') return { reason: 'malformed' };
  const event = acceptedEvent(part.uuid, events, accepted);
  if (!event || event.type !== FIELD_EVENT_TYPE[part.field]) return { reason: 'malformed' };
  const providerOptions = part.providerOptions !== undefined ? { providerOptions: part.providerOptions } : {};

  if (part.field === 'tool-call') {
    return { value: { type: 'tool-call', toolCallId: String(looseData(event).toolUseId ?? ''), toolName: String(looseData(event).toolName ?? ''), input: looseData(event).toolInput ?? {}, ...providerOptions } };
  }
  if (part.field === 'tool-result') {
    const toolName = String(looseData(event).toolName ?? '');
    const text = String(looseData(event).toolResult ?? '');
    let output: any;
    // The oversized notes, recomputed from fields (PrunedDescriptor's WHY); '' when none.
    let notesText = '';
    if (part.pruned && 'oversized' in part.pruned) {
      const notes: unknown = part.pruned.oversized;
      if (!Array.isArray(notes) || !notes.length || !notes.every(validNote)) return { reason: 'malformed' };
      notesText = notes.map(n => `\n${imageNote(n)}`).join('');
    }
    if (part.pruned && 'keepChars' in part.pruned) {
      // WHY: keepChars indexes into the event text; a value the text cannot support
      // would silently produce a DIFFERENT string than the model was sent.
      const keepChars = part.pruned.keepChars;
      if (!Number.isSafeInteger(keepChars) || keepChars < 0 || keepChars > text.length) return { reason: 'malformed' };
      output = { type: 'text', value: prunedToolResultText(text, keepChars) };
    } else if (part.pruned && 'oversized' in part.pruned && !part.images?.length) output = { type: 'text', value: text + notesText };
    else if (part.pruned && !('oversized' in part.pruned)) output = { type: 'text', value: imageCollapsedToolResultText(text, toolName) };
    else if (part.images?.length) {
      const files: any[] = [];
      for (const image of part.images) {
        const data = await restoreImage(image, limits);
        if (data === 'oversized') return { reason: 'image-oversized' };
        if (!data) return { reason: 'image-mismatch' };
        files.push({ type: 'file', mediaType: image.mediaType, data: { type: 'data', data }, ...(image.filename !== undefined ? { filename: image.filename } : {}) });
      }
      // notesText is '' unless this is a MIXED result (a sibling collapsed to its note).
      output = { type: 'content', value: [{ type: 'text', text: text + notesText }, ...files] };
    } else output = { type: 'text', value: text };
    return { value: { type: 'tool-result', toolCallId: String(looseData(event).toolUseId ?? ''), toolName, output, ...providerOptions } };
  }

  const text = eventText(event, part.field);
  if (text === null) return { reason: 'malformed' };
  return { value: { type: part.field === 'reasoning-text' ? 'reasoning' : 'text', text, ...providerOptions } };
}

async function restoreContent(raw: ContentDescriptor | undefined, events: Map<string, TranscriptEvent>, accepted: Set<string>, limits?: ImageLimits): Promise<Resolved> {
  if (!record(raw)) return { reason: 'malformed' };
  const descriptor = raw as ContentDescriptor;
  if (descriptor.kind === 'literal') return typeof descriptor.value === 'string' ? { value: descriptor.value } : { reason: 'malformed' };
  if (descriptor.kind === 'concat') {
    const text = concatText(descriptor.uuids, descriptor.field, events, accepted);
    return text === null ? { reason: 'malformed' } : { value: text };
  }
  if (descriptor.kind === 'event') {
    // WHY: message-level content is a STRING; a tool-call/tool-result field here would
    // otherwise resolve through the text path and restore as an empty message.
    if (!isTextField(descriptor.field)) return { reason: 'malformed' };
    const event = acceptedEvent(descriptor.uuid, events, accepted);
    const text = event && eventText(event, descriptor.field);
    return text === null || text === undefined ? { reason: 'malformed' } : { value: text };
  }
  if (descriptor.kind !== 'parts' || !Array.isArray(descriptor.parts)) return { reason: 'malformed' };
  const parts: any[] = [];
  for (const part of descriptor.parts) {
    const resolved = await restorePart(part, events, accepted, limits);
    if ('reason' in resolved) return resolved;
    parts.push(resolved.value);
  }
  return { value: parts };
}
