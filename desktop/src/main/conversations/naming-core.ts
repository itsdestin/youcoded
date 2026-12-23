// desktop/src/main/conversations/naming-core.ts
// Pure record logic for who chose a conversation's name (user or app); IO is naming-store.ts.
// WHY a separate record: parseRecord (store-core.ts) rebuilds a fixed whitelist, so an older client
// rewriting a ConversationRecord drops unknown fields; it never opens this directory.
// ConversationRecord.title stays the projection old clients display.
// The merge is a lattice join like mergeRecords, so devices converge in any order.
import { laterOf, ts } from './store-core';
import { withoutWebChips } from '../../shared/untrusted';
import { refsAsLabels } from '../../renderer/components/context-menu/compose-ref';

// WHY: slice counts UTF-16 units; back off one rather than split an emoji's surrogate pair.
function cutText(s: string, max: number): string {
  if (s.length <= max) return s;
  const c = s.charCodeAt(max - 1);
  return s.slice(0, c >= 0xd800 && c <= 0xdbff ? max - 1 : max);
}

export const NAMING_SCHEMA_VERSION = 1;

const EPOCH = '1970-01-01T00:00:00.000Z';

/** The rename dialog caps input at this too. */
export const MANUAL_NAME_MAX = 160;
/** Longest Basic/AI-derived name. Matches session-store's DERIVED_TITLE_MAX. */
export const AUTO_NAME_MAX = 60;
/** Basic mode's shorter cap: a raw quote needs the ellipsis to read as one. */
const BASIC_NAME_MAX = 48;

export interface NamingRecord {
  schema: number;
  id: string;
  provider: string;
  /** The user's chosen name; '' means never set or cleared. */
  manual: string;
  /** ISO time `manual` last changed, set OR cleared, so a clear can beat an older name. */
  manualAt: string;
  /** Latest automatic name, kept so clearing `manual` reveals it at once. */
  auto: string;
  autoAt: string;
  /** Assistant replies seen (not tool steps). Merges by max so an offline device cannot rewind. */
  replies: number;
  /** `replies` at the last automatic naming attempt; merges by max. */
  reviewed: number;
}

export function emptyNamingRecord(id: string, provider: string): NamingRecord {
  return {
    schema: NAMING_SCHEMA_VERSION,
    id,
    provider,
    manual: '',
    // Epoch, not now: an untouched record must lose every merge against a real user choice.
    manualAt: EPOCH,
    auto: '',
    autoAt: EPOCH,
    replies: 0,
    reviewed: 0,
  };
}

const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
// Unparseable timestamps become EPOCH so corrupt text does not round-trip to peers.
const when = (v: unknown): string => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : EPOCH);
const count = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0);

/** Null on anything invalid, so a corrupt file costs one conversation, never the list. */
export function parseNamingRecord(json: string): NamingRecord | null {
  let raw: any;
  try { raw = JSON.parse(json); } catch { return null; }
  if (!raw || typeof raw !== 'object') return null;
  if (raw.schema !== NAMING_SCHEMA_VERSION) return null;
  if (typeof raw.id !== 'string' || !raw.id) return null;
  if (typeof raw.provider !== 'string' || !raw.provider) return null;
  return {
    schema: NAMING_SCHEMA_VERSION,
    id: raw.id,
    provider: raw.provider,
    manual: cutText(str(raw.manual), MANUAL_NAME_MAX),
    manualAt: when(raw.manualAt),
    auto: cutText(str(raw.auto), AUTO_NAME_MAX),
    autoAt: when(raw.autoAt),
    replies: count(raw.replies),
    reviewed: count(raw.reviewed),
  };
}

/**
 * Field-level merge. Each name keeps its own timestamp, never conversation activity: a name typed
 * on an idle device must not lose to a busier device's newer turn.
 */
export function mergeNamingRecords(a: NamingRecord, b: NamingRecord): NamingRecord {
  const manual = laterOf(
    { v: a.manual, at: a.manualAt }, { v: b.manual, at: b.manualAt },
    ts(a.manualAt), ts(b.manualAt),
  );
  const auto = laterOf(
    { v: a.auto, at: a.autoAt }, { v: b.auto, at: b.autoAt },
    ts(a.autoAt), ts(b.autoAt),
  );
  return {
    schema: NAMING_SCHEMA_VERSION,
    id: a.id || b.id,
    provider: a.provider || b.provider,
    manual: manual.v,
    manualAt: manual.at,
    auto: auto.v,
    autoAt: auto.at,
    replies: Math.max(a.replies, b.replies),
    reviewed: Math.max(a.reviewed, b.reviewed),
  };
}

/** True when the user owns this conversation's name right now. */
export function isManuallyNamed(rec: NamingRecord | null | undefined): boolean {
  return !!rec && rec.manual !== '';
}

/** Manual, else automatic, else `fallback`; an empty slot never blanks a name. */
export function effectiveName(
  rec: NamingRecord | null | undefined,
  fallback: string,
): { name: string; manual: boolean } {
  if (rec && rec.manual) return { name: rec.manual, manual: true };
  if (rec && rec.auto) return { name: rec.auto, manual: false };
  return { name: fallback, manual: false };
}

/** Returns '' for blank input, which callers must refuse: clearing is a separate, explicit action. */
export function normalizeManualName(raw: string): string {
  return cutText(String(raw ?? '').replace(/\s+/g, ' ').trim(), MANUAL_NAME_MAX);
}

/** One generated line as a title: strips one layer of quotes, collapses whitespace, caps length. */
export function sanitizeAutoName(raw: string): string {
  let t = String(raw ?? '').trim();
  if (t.length >= 2) {
    const first = t[0];
    const last = t[t.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) t = t.slice(1, -1).trim();
  }
  return cutText(t.replace(/\s+/g, ' ').trim(), AUTO_NAME_MAX);
}

// WHY: the patterns below take quadratic time on a long run with no spaces (30,000 characters: 10 s), on the
// main thread. A title keeps a few dozen characters, so only the opening is read.
const TITLE_SOURCE_MAX = 2000;
/** The punctuation trims in basicNameFrom are quadratic too, so they get a shorter cut. */
const TITLE_SENTENCE_MAX = 400;

/** For titles: reduces path tokens to basenames without Node APIs, reading only the opening of a long text.
 *  URLs and paths ending in a separator stay. */
export function shortenPathTokens(text: string): string {
  const raw = String(text ?? '');
  // trimStart, so a long blank stretch does not use up the whole cut.
  const source = raw.length > TITLE_SOURCE_MAX ? cutText(raw.trimStart(), TITLE_SOURCE_MAX) : raw;
  const protectedTokens: string[] = [];
  const protectedText = source.replace(/(?:[A-Za-z][A-Za-z0-9+.-]+:)[^\s]*/gi, (token) => {
    protectedTokens.push(token);
    return `\u0000${protectedTokens.length - 1}\u0000`;
  });
  return protectedText
    // WHY: unrooted slash compounds need two directories, so prose like and/or survives.
    .replace(/(?:(?:[A-Za-z]:[\\/]|\.\.?[\\/]|\/)(?:[\w.-]+[\\/])+|(?:[\w.-]+[\\/]){2,})[\w.-]+(?:\.[A-Za-z0-9]+)?/g, (token, offset: number, whole: string) => {
      const start = offset;
      const end = offset + token.length;
      const left = whole[start - 1] ?? '';
      const right = whole[end] ?? '';
      // A relative path must be delimited from prose.
      const absolute = /^(?:[A-Za-z]:[\\/]|\/)/.test(token);
      const drivePath = /^[A-Za-z]:[\\/]/.test(token);
      // A trailing slash belongs to the same (incomplete) path token.
      if (right === '/' || right === '\\') return token;
      if (!absolute && !drivePath && (/[\w.-]/.test(left) || /[\w.-]/.test(right))) return token;
      return token.slice(Math.max(token.lastIndexOf('/'), token.lastIndexOf('\\')) + 1);
    })
    .replace(/\u0000(\d+)\u0000/g, (_marker, index) => protectedTokens[Number(index)]);
}

/** Drop leading rooted attachment paths from a sent message, unless nothing else follows. */
export function stripLeadingAttachmentPaths(text: string): string {
  const raw = String(text ?? '');
  const rest = raw.replace(/^\s*(?:(?:[A-Za-z]:[\\/]|\/)\S*\s+)+/, '');
  return rest.trim() ? rest : raw;
}

// Request openers to strip, longest first. Conservative: only goes if something is left.
const OPENERS = [
  'i would like you to', 'i would like to', "i'd like you to", "i'd like to",
  'i want you to', 'i want to', 'i need you to', 'i need to',
  'can you please', 'could you please', 'would you please', 'will you please',
  'can you', 'could you', 'would you', 'will you', 'can we', 'could we',
  'we should probably', 'we should', 'we need to', 'we could',
  'please help me', 'help me out with', 'help me with', 'help me', 'help',
  'lets try to', "let's try to", 'lets try', "let's try", 'lets', "let's",
  'id like you to', 'id like to',
  'please', 'pls', 'plz',
  'hey', 'hi', 'hello', 'yo', 'ok', 'okay', 'so', 'right',
  'quick question', 'question',
];
// Filler that survives an opener strip.
const LEADING_FILLER = ['just', 'quickly', 'now', 'also', 'then', 'first'];
// Politeness a title never wants.
const TRAILING_FILLER = ['please', 'pls', 'plz', 'thanks', 'thank you', 'thx', 'ta', 'cheers'];
/** Past this a derived name reads as a quote. */
const BASIC_NAME_WORDS = 7;

const stripLeading = (text: string, phrases: readonly string[]): string => {
  for (const phrase of phrases) {
    // Word boundary, so "sofa" is not the opener "so".
    if (text.toLowerCase().startsWith(phrase) && /^[\s,:]/.test(text.slice(phrase.length) || ' ')) {
      return text.slice(phrase.length).replace(/^[\s,:]+/, '');
    }
  }
  return text;
};

/**
 * Basic mode's name, with no model call. Only subtracts (openers, politeness, extra words), so it
 * never claims what the message did not say; falls back to the opening sentence.
 */
export function basicNameFrom(firstMessage: string): string {
  // A sent reference is a hidden grammar; the name reads it as the chip the person saw.
  const collapsed = shortenPathTokens(stripLeadingAttachmentPaths(refsAsLabels(withoutWebChips(String(firstMessage ?? '')))))
    // Markdown marks are formatting, not words.
    .replace(/^[#>\s]*[#>][#>\s]*/, '')
    .replace(/[*`]/g, '')
    // Underscores only where they format: `frost_date` keeps its own.
    .replace(/(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}])/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!collapsed) return '';

  // First sentence or line.
  const opening = cutText(collapsed, TITLE_SENTENCE_MAX);
  const firstSentence = opening.split(/(?<=[.!?])\s+/)[0] ?? opening;

  // Trailing politeness first, or "please help me, thanks" ends up named "thanks".
  const dropTrailing = (text: string): string => {
    let out = text;
    for (const phrase of TRAILING_FILLER) {
      out = out.replace(new RegExp(`(^|[\\s,]+)${phrase}[.!?\\s]*$`, 'i'), '');
    }
    return out.replace(/[\s.,!?;:]+$/, '');
  };
  const base = dropTrailing(firstSentence) || firstSentence;

  let core = stripLeading(base, OPENERS);
  core = stripLeading(core, LEADING_FILLER);
  // A second opener often hides behind the first.
  core = stripLeading(core, OPENERS);
  core = stripLeading(core, LEADING_FILLER);
  core = dropTrailing(core);

  // Everything was an opener: keep what the user wrote.
  if (core.replace(/[^A-Za-z0-9]/g, '').length < 3) core = base;

  // Prefer a whole first clause, but only of 3+ words ("Currently, ..." must not become "Currently").
  const clause = core.split(/,\s+/)[0];
  let dropped = false;
  if (clause && clause !== core && clause.split(' ').filter(Boolean).length >= 3) {
    core = clause;
    dropped = true;
  }

  const words = core.split(' ').filter(Boolean);
  let name = words.slice(0, BASIC_NAME_WORDS).join(' ');
  const trimmedWords = dropped || words.length > BASIC_NAME_WORDS;
  if (name.length > BASIC_NAME_MAX) {
    const cut = cutText(name, BASIC_NAME_MAX);
    const lastSpace = cut.lastIndexOf(' ');
    // Back off to the last space unless that leaves a stub.
    name = (lastSpace > 20 ? cut.slice(0, lastSpace) : cut) + '…';
  } else if (trimmedWords) {
    name = `${name}…`;
  }
  // Sentence case, not Title Case.
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/**
 * Replies at which the next automatic review is due: 1, 3, then every 25.
 * A "passed the next mark" test, not equality: completion events can be replayed or missed.
 */
export function nextReviewAt(reviewed: number): number {
  if (reviewed < 1) return 1;
  if (reviewed < 3) return 3;
  return 3 + 25 * (Math.floor((reviewed - 3) / 25) + 1);
}

/** True when this conversation has reached its next scheduled review. */
export function isReviewDue(rec: NamingRecord): boolean {
  return rec.replies >= nextReviewAt(rec.reviewed);
}
