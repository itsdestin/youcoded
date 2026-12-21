// desktop/src/main/conversations/naming-core.ts
//
// PURE record logic for session NAME OWNERSHIP — who chose a conversation's
// name, the user or the assistant. No fs/path/os imports; the IO shell
// (naming-store.ts) does disk work. Same pure-core/IO-shell split as
// store-core.ts / conversation-store.ts.
//
// WHY a record of its own, rather than fields on ConversationRecord: that
// record's parseRecord (store-core.ts) reconstructs a fixed whitelist of
// fields, so an OLDER client that reads and rewrites a record silently drops
// any field it has never heard of. Ownership added there would survive only
// until the first write from a build that predates it — exactly the case
// (mixed-version devices syncing) it exists to protect. A separate file in a
// directory older clients never open cannot be rewritten by them at all.
// ConversationRecord.title stays the compatibility PROJECTION of the name so
// old clients still display it; this record is the authority on who owns it.
//
// The merge is a lattice join like mergeRecords: commutative, associative and
// content-tiebroken, so two devices folding the same pair converge byte for
// byte regardless of order.
import { laterOf, ts } from './store-core';

// WHY: .slice counts UTF-16 units, so a cut through an emoji leaves half of it
// (a broken character everywhere the name is shown and synced). Back off one
// unit when the cut would split a pair.
function cutText(s: string, max: number): string {
  if (s.length <= max) return s;
  const c = s.charCodeAt(max - 1);
  return s.slice(0, c >= 0xd800 && c <= 0xdbff ? max - 1 : max);
}

export const NAMING_SCHEMA_VERSION = 1;

const EPOCH = '1970-01-01T00:00:00.000Z';

/** Longest manual name we will store. The dialog caps input at 160 too. */
export const MANUAL_NAME_MAX = 160;
/** Longest Basic/AI-derived name. Matches session-store's DERIVED_TITLE_MAX. */
export const AUTO_NAME_MAX = 60;
/** Basic mode cuts the opening request shorter than that — it is a raw quote,
 *  not a summary, so it needs the ellipsis to read as one. Matches
 *  session-browser's FALLBACK_TITLE_MAX. */
const BASIC_NAME_MAX = 48;

export interface NamingRecord {
  schema: number;
  id: string;
  provider: string;
  /** The name the USER chose. '' means none — never set, or cleared. */
  manual: string;
  /** ISO — when `manual` last CHANGED, set OR cleared. A clear is a real
   *  event with its own timestamp, which is what lets "I cleared this on my
   *  laptop" beat "I named it yesterday on my phone" instead of losing to it. */
  manualAt: string;
  /** The most recent automatic name. Kept even while a manual name is set, so
   *  clearing the manual name can reveal it immediately instead of waiting for
   *  the next review. */
  auto: string;
  autoAt: string;
  /** Completed assistant replies seen for this conversation. Tool steps are
   *  not replies. Monotonic; merges by max so a device that was offline for
   *  ten replies cannot rewind the schedule. */
  replies: number;
  /** `replies` as of the last automatic naming ATTEMPT — the schedule cursor.
   *  Also merges by max: a review that happened must not un-happen. */
  reviewed: number;
}

export function emptyNamingRecord(id: string, provider: string): NamingRecord {
  return {
    schema: NAMING_SCHEMA_VERSION,
    id,
    provider,
    manual: '',
    // Epoch, not "now": a record that has never carried a user choice must
    // LOSE every merge against one that has, no matter which device wrote it
    // last. Stamping it with the current time would let an untouched record
    // from a second device erase a name the user typed a minute ago.
    manualAt: EPOCH,
    auto: '',
    autoAt: EPOCH,
    replies: 0,
    reviewed: 0,
  };
}

const str = (v: unknown, fallback = ''): string => (typeof v === 'string' ? v : fallback);
// An unparseable timestamp becomes EPOCH rather than staying garbage: ts()
// maps garbage to 0, which would silently behave like EPOCH in comparisons
// but round-trip the corrupt text to peers forever.
const when = (v: unknown): string => (typeof v === 'string' && !Number.isNaN(Date.parse(v)) ? v : EPOCH);
const count = (v: unknown): number => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : 0);

/** Parse + validate one naming file. Returns null on anything invalid, so a
 *  corrupt file costs exactly one conversation's ownership, never the list. */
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
 * Field-level merge. The two name slots travel with their OWN timestamps and
 * never with conversation activity — the whole point of this record is that a
 * name you typed on an idle device must not lose to a busier device's newer
 * turn (which is exactly how ConversationRecord.title merges, and exactly why
 * title alone cannot carry ownership).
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

/**
 * The name to display. Manual wins outright; otherwise the stored automatic
 * name; otherwise whatever the caller already had (store title, transcript
 * fallback, placeholder). `fallback` is never overridden by an EMPTY slot —
 * an untouched naming record must not blank out a name the old pipeline set.
 */
export function effectiveName(
  rec: NamingRecord | null | undefined,
  fallback: string,
): { name: string; manual: boolean } {
  if (rec && rec.manual) return { name: rec.manual, manual: true };
  if (rec && rec.auto) return { name: rec.auto, manual: false };
  return { name: fallback, manual: false };
}

/**
 * Trim a name the user typed. Returns '' for blank/whitespace-only input,
 * which callers must REFUSE rather than store — clearing is a separate,
 * explicitly-requested operation, so a stray Save on an empty box must not
 * silently hand the conversation back to automatic naming.
 */
export function normalizeManualName(raw: string): string {
  return cutText(String(raw ?? '').replace(/\s+/g, ' ').trim(), MANUAL_NAME_MAX);
}

/** Clean one generated line into a single-line title. Strips one layer of
 *  wrapping quotes (models add them despite being told not to), collapses
 *  newlines so it renders on one line in a pill, and caps length. */
export function sanitizeAutoName(raw: string): string {
  let t = String(raw ?? '').trim();
  if (t.length >= 2) {
    const first = t[0];
    const last = t[t.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) t = t.slice(1, -1).trim();
  }
  return cutText(t.replace(/\s+/g, ' ').trim(), AUTO_NAME_MAX);
}

/** Reduce filesystem path tokens to their basename without Node APIs, so this
 *  pure helper is safe to share with browser-facing naming code. URLs and
 *  incomplete paths ending in a separator are intentionally left unchanged. */
export function shortenPathTokens(text: string): string {
  const protectedTokens: string[] = [];
  const protectedText = String(text ?? '').replace(/(?:[A-Za-z][A-Za-z0-9+.-]+:)[^\s]*/gi, (token) => {
    protectedTokens.push(token);
    return `\u0000${protectedTokens.length - 1}\u0000`;
  });
  return protectedText
    // WHY: an explicit root identifies a path after one directory; unrooted
    // slash compounds still need two directories to avoid prose like and/or.
    .replace(/(?:(?:[A-Za-z]:[\\/]|\.\.?[\\/]|\/)(?:[\w.-]+[\\/])+|(?:[\w.-]+[\\/]){2,})[\w.-]+(?:\.[A-Za-z0-9]+)?/g, (token, offset: number, whole: string) => {
      const start = offset;
      const end = offset + token.length;
      const left = whole[start - 1] ?? '';
      const right = whole[end] ?? '';
      // A path must be delimited from prose; slash compounds like and/or or
      // input/output are not filesystem paths. Absolute paths are unambiguous.
      const absolute = /^(?:[A-Za-z]:[\\/]|\/)/.test(token);
      const drivePath = /^[A-Za-z]:[\\/]/.test(token);
      // The regex can match the filename PREFIX of an incomplete path such as
      // src/components/App.tsx/; the slash belongs to the same token.
      if (right === '/' || right === '\\') return token;
      if (!absolute && !drivePath && (/[\w.-]/.test(left) || /[\w.-]/.test(right))) return token;
      return token.slice(Math.max(token.lastIndexOf('/'), token.lastIndexOf('\\')) + 1);
    })
    .replace(/\u0000(\d+)\u0000/g, (_marker, index) => protectedTokens[Number(index)]);
}

/** Drop the attachment paths a sent message opens with ("/data/.../a.txt /data/.../b.png What is in these?").
 *  WHY (2026-11-01 phone test): the paths are file plumbing, not what the conversation is about, so a title built
 *  from the first words read "yc-attach-test.txt W…". Only leading ROOTED paths go (absolute or drive-letter),
 *  and only when words follow them; an attachment-only message keeps its text so it still gets some title. */
export function stripLeadingAttachmentPaths(text: string): string {
  const raw = String(text ?? '');
  const rest = raw.replace(/^\s*(?:(?:[A-Za-z]:[\\/]|\/)\S*\s+)+/, '');
  return rest.trim() ? rest : raw;
}

// How people open a request. Stripping these is what turns a quoted sentence
// into something that reads like a name: "can you help me fix the scroll bug"
// is a sentence about ME asking; "Fix the scroll bug" is what the conversation
// is ABOUT. Ordered longest-first so "i would like you to" wins over "i".
// Deliberately conservative — an opener only goes if what follows still says
// something, which the caller checks.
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
// Filler that survives an opener strip and still adds nothing: "just", as in
// "just fix the scroll bug".
const LEADING_FILLER = ['just', 'quickly', 'now', 'also', 'then', 'first'];
// Politeness at the end, which a title never wants.
const TRAILING_FILLER = ['please', 'pls', 'plz', 'thanks', 'thank you', 'thx', 'ta', 'cheers'];
/** A derived name is a phrase, not a sentence. Past this it stops reading as
 *  a name and starts reading as a quote — which is what this replaced. */
const BASIC_NAME_WORDS = 7;

const stripLeading = (text: string, phrases: readonly string[]): string => {
  for (const phrase of phrases) {
    // Word-boundary match, so "sofa" is not read as the opener "so".
    if (text.toLowerCase().startsWith(phrase) && /^[\s,:]/.test(text.slice(phrase.length) || ' ')) {
      return text.slice(phrase.length).replace(/^[\s,:]+/, '');
    }
  }
  return text;
};

/**
 * Basic mode's whole algorithm — and it is an algorithm, not a quotation. No
 * model call, no network, no cost.
 *
 * WHY it is not simply the opening request, which is what it used to be:
 * quoting the message back is indistinguishable from the transcript-derived
 * fallback the app already had, so Basic looked like it had done nothing
 * (Destin, 2026-09-09: "I thought it would still be a bit more semantically
 * useful ... rather than just literally re-typing my original message").
 *
 * What it does: take the first sentence, drop the way people open a request
 * ("can you", "i want you to", "please"), drop trailing politeness, keep the
 * first few words, and capitalise. Every step is a subtraction — nothing is
 * invented, so the name can never claim something the message did not say.
 * When subtraction leaves nothing usable it falls back to the quoted opening,
 * which is always better than a blank.
 */
export function basicNameFrom(firstMessage: string): string {
  const collapsed = shortenPathTokens(stripLeadingAttachmentPaths(String(firstMessage ?? '')))
    // Markdown marks are formatting, not words. A message that opens with a
    // heading or bold text would otherwise be named "## Source Extractor" —
    // which looks like the app is showing you its own plumbing.
    .replace(/^[#>\s]*[#>][#>\s]*/, '')
    .replace(/[*_`]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!collapsed) return '';

  // The first sentence, or the first line — whichever ends sooner. A request
  // usually leads with what it wants and follows with the detail.
  const firstSentence = collapsed.split(/(?<=[.!?])\s+/)[0] ?? collapsed;

  // Trailing politeness FIRST: "please help me, thanks" must lose the thanks
  // before the openers run, or stripping "please help me" leaves "thanks" as
  // the name — which is the one word in it that means least.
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
  // A second opener often hides behind the first: "hey can you fix this".
  core = stripLeading(core, OPENERS);
  core = stripLeading(core, LEADING_FILLER);
  core = dropTrailing(core);

  // Everything was an opener ("please help me") — the subtraction has nothing
  // left to name, so keep the words the user actually wrote.
  if (core.replace(/[^A-Za-z0-9]/g, '').length < 3) core = base;

  // Cut at the first clause boundary when there is a real clause before it.
  // "Waywallen isn't working again, currently stuck on a black wallpaper"
  // names itself in its first four words; cutting mid-phrase at the word
  // budget instead would read as a quote that ran out of room. The guard is
  // the 3-word minimum — "Currently, the app has a home page" must not become
  // "Currently".
  const clause = core.split(/,\s+/)[0];
  let dropped = false;
  if (clause && clause !== core && clause.split(' ').filter(Boolean).length >= 3) {
    core = clause;
    dropped = true; // the rest of the sentence went with it — say so
  }

  const words = core.split(' ').filter(Boolean);
  let name = words.slice(0, BASIC_NAME_WORDS).join(' ');
  const trimmedWords = dropped || words.length > BASIC_NAME_WORDS;
  if (name.length > BASIC_NAME_MAX) {
    const cut = cutText(name, BASIC_NAME_MAX);
    const lastSpace = cut.lastIndexOf(' ');
    // Same word-boundary rule as session-browser's cleanTitle: back off to the
    // last space, unless that leaves a stub, in which case hard-cut.
    name = (lastSpace > 20 ? cut.slice(0, lastSpace) : cut) + '…';
  } else if (trimmedWords) {
    name = `${name}…`;
  }
  // Sentence case, not Title Case: this is a phrase the user wrote, and
  // Title-Casing It Reads Like A Headline Someone Else Chose.
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/**
 * The reply count at which the NEXT automatic review is due, given the count
 * at the last one. The approved cadence is replies 1, 3, then every 25 —
 * 1, 3, 28, 53, 78 … — with tool steps excluded upstream.
 *
 * WHY a cursor rather than an equality test on the live count: completion
 * events can be replayed (takeover/resume replays a terminal event) and can be
 * missed (the app was closed for three replies of a session another device
 * ran). `replies === 28` would double-fire on the first and never fire on the
 * second. A "have we passed the next mark" comparison does the right thing in
 * both cases.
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
