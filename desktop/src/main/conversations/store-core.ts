// Pure record logic for the Conversation Store (no fs/path/os); IO is conversation-store.ts.
import type { SessionProvider, PortableModelRef } from '../../shared/types';
import { isPlaceholderModelId } from '../../shared/model-ids';

// SECURITY: provider and record ids become path segments and are reachable from IPC/remote, so
// allowlist the charset (no separators or NUL) and reject '.' and '..'.
// Windows maps names like 'con.json' to devices. Keep in sync with sync-spaces/guards.ts.
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;
const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
export const isSafeSegment = (s: string) =>
  SAFE_SEGMENT_RE.test(s) && s !== '.' && s !== '..' && !WINDOWS_RESERVED.test(s);
// Re-exported for this module's importers; it lives in shared/ because PastSession needs it.
export type { PortableModelRef };

export const RECORD_SCHEMA_VERSION = 1;

// `updatedAt` lets one flag merge independently of the record.
export interface FlagState { value: boolean; updatedAt: string }

export interface ConversationRecord {
  schema: number;
  id: string;                    // provider-stable conversation id (CC: session UUID)
  provider: SessionProvider | string; // 'claude' today; string-open for future providers
  projectName: string;           // portable cross-device key (folder basename)
  originalPath: string;          // path on the device that created it
  title: string;                 // '' means untitled
  lastActive: string;            // ISO-8601 — set at EVENT time, never from file mtime
  device: string;                // last device that ran a turn
  flags: Record<string, FlagState>;
  transcriptRef: string;         // space-relative, e.g. 'claude/transcripts/<key>/<id>.jsonl'
  createdAt: string;             // ISO-8601
  note: string;                  // user freeform note; '' means none
  noteUpdatedAt: string;         // ISO — own timestamp for independent merge
  lastUsedModel?: PortableModelRef; // portable — see PortableModelRef; absent until a turn runs
}

// Drop malformed flags: they would corrupt the per-flag newest-wins comparison.
function sanitizeFlags(raw: unknown): Record<string, FlagState> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, FlagState> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    const f = v as FlagState | null;
    if (f && typeof f === 'object' && typeof f.value === 'boolean' && typeof f.updatedAt === 'string') {
      out[k] = { value: f.value, updatedAt: f.updatedAt };
    }
  }
  return out;
}

// Keep lastUsedModel only when every field is a non-empty string, else drop the FIELD, never the
// record. The shape check cannot catch a device-local providerId; writers must not pass one.
function sanitizeModelRef(raw: unknown): PortableModelRef | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const r = raw as Partial<Record<keyof PortableModelRef, unknown>>;
  // Drop the `<synthetic>` placeholder on read too: older records carry it, and the store overlay
  // would otherwise override the transcript scan with it.
  if (
    typeof r.modelId === 'string' && r.modelId && !isPlaceholderModelId(r.modelId) &&
    typeof r.providerType === 'string' && r.providerType &&
    typeof r.providerLabel === 'string' && r.providerLabel
  ) {
    return { modelId: r.modelId, providerType: r.providerType, providerLabel: r.providerLabel };
  }
  return undefined;
}

// Null on anything invalid, so a corrupt record costs one conversation, never the list.
export function parseRecord(json: string): ConversationRecord | null {
  let raw: any;
  try { raw = JSON.parse(json); } catch { return null; }
  if (!raw || typeof raw !== 'object') return null;
  if (raw.schema !== RECORD_SCHEMA_VERSION) return null;
  if (typeof raw.id !== 'string' || !raw.id) return null;
  if (typeof raw.provider !== 'string' || !raw.provider) return null;
  // lastActive drives every merge, so it must parse.
  if (typeof raw.lastActive !== 'string' || Number.isNaN(Date.parse(raw.lastActive))) return null;
  const lastUsedModel = sanitizeModelRef(raw.lastUsedModel);
  return {
    schema: RECORD_SCHEMA_VERSION,
    id: raw.id,
    provider: raw.provider,
    // Missing strings default to ''.
    projectName: typeof raw.projectName === 'string' ? raw.projectName : '',
    originalPath: typeof raw.originalPath === 'string' ? raw.originalPath : '',
    title: typeof raw.title === 'string' ? raw.title : '',
    lastActive: raw.lastActive,
    device: typeof raw.device === 'string' ? raw.device : '',
    flags: sanitizeFlags(raw.flags),
    transcriptRef: typeof raw.transcriptRef === 'string' ? raw.transcriptRef : '',
    // Corrupt createdAt must not survive: ts() maps it to 0, which would win "earliest" forever.
    createdAt:
      typeof raw.createdAt === 'string' && !Number.isNaN(Date.parse(raw.createdAt))
        ? raw.createdAt
        : raw.lastActive,
    note: typeof raw.note === 'string' ? raw.note : '',
    // Never claim a note edit that did not happen.
    noteUpdatedAt:
      typeof raw.noteUpdatedAt === 'string' && !Number.isNaN(Date.parse(raw.noteUpdatedAt))
        ? raw.noteUpdatedAt
        : (typeof raw.createdAt === 'string' && !Number.isNaN(Date.parse(raw.createdAt))
            ? raw.createdAt : raw.lastActive),
    // Absent means the key is left off, not `undefined`.
    ...(lastUsedModel ? { lastUsedModel } : {}),
  };
}

// Unparseable → 0, so it always loses "newest wins".
export const ts = (iso: string) => Date.parse(iso) || 0;

// The later of two values under a TOTAL order (timestamp, then JSON text). WHY: merge(a,b) must
// equal merge(b,a), or devices ping-pong instead of converging.
export function laterOf<T>(x: T, y: T, tx: number, ty: number): T {
  if (tx !== ty) return tx > ty ? x : y;
  return JSON.stringify(x) >= JSON.stringify(y) ? x : y;
}

// Non-empty and not the legacy 'Untitled' placeholder.
// Do NOT unify with isRealSessionName (shared/session-title.ts): widening this changes sync results
// on records already on other devices.
const realTitle = (t: string) => (t && t !== 'Untitled' ? t : '');

// Earliest createdAt, content-tiebroken so devices byte-converge.
export function earliestOf(x: string, y: string): string {
  const tx = ts(x);
  const ty = ts(y);
  if (tx !== ty) return tx < ty ? x : y;
  return x <= y ? x : y;
}

// Field-level merge, shared by the live upsert and the conflict healer.
export function mergeRecords(a: ConversationRecord, b: ConversationRecord): ConversationRecord {
  // lastActive/device travel with whichever side saw the later turn.
  const newer = laterOf(a, b, ts(a.lastActive), ts(b.lastActive));
  const older = newer === a ? b : a;
  // Flags merge per key by their own updatedAt; keys sorted so the output is byte-stable.
  const flags: Record<string, FlagState> = {};
  const flagKeys = [...new Set([...Object.keys(a.flags), ...Object.keys(b.flags)])].sort();
  for (const k of flagKeys) {
    const fa = a.flags[k];
    const fb = b.flags[k];
    flags[k] = fa && fb ? laterOf(fa, fb, ts(fa.updatedAt), ts(fb.updatedAt)) : (fa ?? fb);
  }
  // A real title beats a placeholder, else newer wins. NOT associative: foldConflictCopies
  // compensates.
  const title = realTitle(newer.title) || realTitle(older.title) || newer.title || older.title;
  // Note has its own timestamp: an idle device's edit must not lose to a busier one's turn.
  const notePick = laterOf(
    { v: a.note, at: a.noteUpdatedAt }, { v: b.note, at: b.noteUpdatedAt },
    ts(a.noteUpdatedAt), ts(b.noteUpdatedAt),
  );
  return {
    ...newer,
    title,
    note: notePick.v,
    noteUpdatedAt: notePick.at,
    flags,
    // Earliest birth.
    createdAt: earliestOf(a.createdAt, b.createdAt),
    // A real model never loses to an absent one.
    lastUsedModel: newer.lastUsedModel ?? older.lastUsedModel,
  };
}

// Conflict copies are '<base> (from <device>, <date>).json' (guards.ts conflictCopyName).
// `.+` is greedy on purpose: device names may contain ')'.
const CONFLICT_RE = /^(.+) \(from .+\)\.json$/;

export function isConflictCopyName(fileName: string): boolean {
  return CONFLICT_RE.test(fileName);
}

// The canonical filename for a conflict copy, or null.
export function extractConflictBase(fileName: string): string | null {
  const m = CONFLICT_RE.exec(fileName);
  return m ? `${m[1]}.json` : null;
}

// Fold conflict copies into the canonical record. Every field group is picked over the ORIGINAL
// inputs, so directory order cannot change the result: flags and createdAt can use the pairwise
// reduce (associative), but activity, title and model cannot.
export function foldConflictCopies(
  canonical: ConversationRecord,
  copies: ConversationRecord[],
): ConversationRecord {
  const inputs = [canonical, ...copies];
  const folded = copies.reduce((acc, c) => mergeRecords(acc, c), canonical);
  // The latest original supplies the fields a pairwise merge takes from "newer".
  const base = inputs.reduce((x, y) => laterOf(x, y, ts(x.lastActive), ts(y.lastActive)));
  const titled = inputs.filter((r) => realTitle(r.title));
  const title =
    titled.length > 0
      ? titled.reduce((x, y) => laterOf(x, y, ts(x.lastActive), ts(y.lastActive))).title
      : folded.title;
  // A real saved model survives even if the newest copy has none.
  const modeled = inputs.filter((r) => r.lastUsedModel);
  const lastUsedModel =
    modeled.length > 0
      ? modeled.reduce((x, y) => laterOf(x, y, ts(x.lastActive), ts(y.lastActive))).lastUsedModel
      : base.lastUsedModel;
  return {
    ...base,
    title,
    lastUsedModel,
    flags: folded.flags,
    createdAt: folded.createdAt,
    note: folded.note,
    noteUpdatedAt: folded.noteUpdatedAt,
  };
}
