// Settings: small named values the Mesh keeps in step on every device, as `setting` control entries { field, value }.
// PURE. The closed list below is the ONLY place that says which fields exist, what each may hold and how two edits of it are merged.
//
// WHY a closed list with a strict reader per field: members of the set send these, so a hostile or broken one must not be able to put anything but
// the value a field is meant to hold. WHY unknown fields are kept and relayed but ignored (entries.ts): a newer build may add a field; an older build
// must carry it to the others without reading it, exactly like an unknown entry kind, so a mixed set stays safe.
//
// WHERE a field lives is its `scope`. A CHAT setting (the note) is an entry in that chat's own log. The others belong to the person's "personal records":
// things that are not about one chat (a tag's name and colour, a project's name). They are entries too, filed under a reserved key `rec:<kind>:<id>` where a
// chat id would go, in a log of their own (control-log.ts `scope`), so they never show up as chats and never reach a build that does not know them.
import { MeshCryptoError } from '../crypto/errors';

export type SettingValue = string | boolean;
export type SettingScope = 'chat' | 'tag-def' | 'project' | 'set' | 'pref' | 'automation';
export interface SettingSpec {
  /** Which kinds of key take this field. */
  scope: SettingScope | readonly SettingScope[];
  type: 'text' | 'bool';
  /** Longest text, in characters (after cleaning). */
  max?: number;
  /** An empty text is a real value (a cleared note / description); otherwise empty is refused. */
  allowEmpty?: boolean;
  /** Text may have line breaks (a note, a description); otherwise it is one line. */
  multiline?: boolean;
  /** Text that must be exactly one of these (an effort level, a permission mode). WHY strict: a member of the set must not be able to put anything else where a mode is read. */
  oneOf?: readonly string[];
  /** A choice this build does not know is kept as UNREADABLE instead of being ignored: ignoring it would let an earlier, looser value apply. */
  keepUnreadable?: boolean;
  /** Written at every reply or reading, so kept beside the log (newest.ts), where a new value replaces the old, not added to it. */
  beside?: boolean;
  /** 'union': a set of one-word tokens, only ever added to (each entry carries the new ones). 'highest': a whole number that only rises (the largest written wins). 'newest': the edit made later wins (concurrent edits: the later signed time, then the lower id). 'sticky': once any device says true, it is true for good (a stop, a removal, a delete never un-happens by a stale edit). */
  merge: 'newest' | 'sticky' | 'union' | 'highest';
}

/** Claude Code's effort levels (the same list the picker offers). */
const EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high', 'max', 'auto'];
/** Both vocabularies of permission mode: Claude Code chats (the badge's names) and assistant chats. */
/** Stands for a permission mode this build cannot read; whoever starts the chat asks for everything (carried-mode.ts askEverything). Never written by this build. */
export const UNREADABLE = 'unreadable';
export const PERMISSION_MODES: readonly string[] = ['normal', 'auto-accept', 'plan', 'auto', 'bypass', 'ask', 'auto-edit', 'full-auto'];

/** WHY these numbers: the note limit is the app's own (session:set-note refuses more than 8000); the project description limit is PROJECT_DESCRIPTION_MAX (shared/artifacts/types.ts, 200, copied here so the Mesh imports nothing of the app). */
export const SETTING_FIELDS: Readonly<Record<string, SettingSpec>> = {
  // a chat's note (conversations/store-core.ts note + noteUpdatedAt: newest wins on its own clock)
  note: { scope: 'chat', type: 'text', max: 8000, allowEmpty: true, multiline: true, merge: 'newest' },
  // read / unread and the red dot (read-state.ts). `unread` and `waits` come from the device running the chat; `readTo` from whoever reads it
  unread: { scope: 'chat', beside: true, type: 'text', max: 400, merge: 'newest' },
  readTo: { scope: 'chat', beside: true, type: 'text', max: 20, merge: 'highest' },
  waits: { scope: 'chat', beside: true, type: 'text', max: 10, oneOf: ['', 'needs-you', 'error'], allowEmpty: true, merge: 'newest' },
  // a tag's definition (conversations/tag-registry-core.ts: label, colour and archived merge per field, newest wins; a delete must propagate, never resurrect)
  label: { scope: 'tag-def', type: 'text', max: 120, merge: 'newest' },
  color: { scope: 'tag-def', type: 'text', max: 40, merge: 'newest' },
  archived: { scope: 'tag-def', type: 'bool', merge: 'newest' },
  deleted: { scope: ['tag-def', 'automation'], type: 'bool', merge: 'sticky' },
  // an automation (automations-port.ts). `claimed` is the latest due time a device has taken, so it only rises
  def: { scope: 'automation', type: 'text', max: 32_000, multiline: true, merge: 'newest' },
  on: { scope: 'automation', type: 'bool', merge: 'newest' },
  claimed: { scope: 'automation', type: 'text', max: 20, merge: 'highest' },
  claimedBy: { scope: 'automation', type: 'text', max: 64, merge: 'newest' },
  cannot: { scope: 'automation', type: 'text', max: 1000, allowEmpty: true, merge: 'newest' },
  runs: { scope: 'automation', type: 'text', max: 8000, allowEmpty: true, merge: 'newest' },   // the last few runs, as short JSON
  used: { scope: 'automation', type: 'text', max: 8000, allowEmpty: true, merge: 'newest' },   // what each device has run and spent, for the limits
  // a project (sync-spaces/project-registry.ts: displayName and description each on their own clock; `stopped` dominates; a removal is a marker that is only ever added)
  displayName: { scope: 'project', type: 'text', max: 100, merge: 'newest' },
  description: { scope: 'project', type: 'text', max: 200, allowEmpty: true, multiline: true, merge: 'newest' },
  stopped: { scope: 'project', type: 'bool', merge: 'sticky' },
  removed: { scope: 'project', type: 'bool', merge: 'sticky' },
  // WHY tokens and not true/false: every Stop adds its own token; "sync it again" lifts only the tokens its maker has SEEN, so a stop made at the same time still holds
  stops: { scope: 'project', type: 'text', max: 4000, merge: 'union' },
  onAgain: { scope: 'project', type: 'text', max: 4000, merge: 'union' },
  // one device's own "I switched these stops off and have not taken it back" (a record per device); empty once it has
  keeping: { scope: 'project', type: 'text', max: 4000, allowEmpty: true, merge: 'newest' },
  // the whole set's switch for the relay holding messages for devices that are off ("Enable cloud caching?"); every device applies it, so it reads the same everywhere
  cloudCaching: { scope: 'set', type: 'bool', merge: 'newest' },
  // what the super-host says about itself to the others (super-host-projects.ts SuperHostStatus, JSON)
  superHostStatus: { scope: 'set', type: 'text', max: 8000, merge: 'newest' },
  // one preference of the person's (`rec:pref:<name>:<item>`): JSON text the app reads; '' = removed
  pref: { scope: 'pref', type: 'text', max: 32_000, allowEmpty: true, merge: 'newest' },
  // a chat's effort level and Fast mode (Claude Code chats only; per chat since 2026-12-18, so they move with the chat and show right on a watching device)
  effort: { scope: 'chat', type: 'text', max: 10, oneOf: EFFORT_LEVELS, merge: 'newest' },
  fast: { scope: 'chat', type: 'bool', merge: 'newest' },
  // a chat's permission mode as the device running it last knew it (used to start a chat when the hand-over named none)
  permissionMode: { scope: 'chat', type: 'text', max: 16, oneOf: PERMISSION_MODES, keepUnreadable: true, merge: 'newest' },
  // when the running device will send "continue" after a usage limit resets (milliseconds, '' when no wait is on)
  limitWait: { scope: 'chat', type: 'text', max: 20, allowEmpty: true, merge: 'newest' },
};

/** The reserved key of a personal record (where a chat id would go). WHY `rec:` and not a chat-looking id: a chat id is `<runtime>:<id>`; this prefix never is one, so no chat can ever be mistaken for a record or the reverse. */
const RECORD_PREFIX = 'rec:';
export const isRecordKey = (key: string): boolean => key.startsWith(RECORD_PREFIX);
export const tagKey = (id: string): string => `${RECORD_PREFIX}tag-def:${id}`;
export const projectKey = (name: string): string => `${RECORD_PREFIX}project:${name}`;
export const AUTOMATION_PREFIX = `${RECORD_PREFIX}automation:`;
/** The record that stops one project by its shared id (a folder outside YouCoded Projects, which has no name record). */
export const STOP_BY_ID = 'id:';
export const stopKey = (projectId: string): string => projectKey(`${STOP_BY_ID}${projectId}`);
export const tokensOf = (v: SettingValue | string[] | undefined): string[] => (Array.isArray(v) ? v : typeof v === 'string' ? v.split(' ').filter(Boolean) : []);
/** The stops of a project record that nobody has lifted. `stopped: true` is the older one-way stop, token '0'. */
export function liveStops(s: Record<string, SettingValue>): string[] {
  const lifted = new Set(tokensOf(s.onAgain));
  return [...new Set([...tokensOf(s.stops), ...(s.stopped === true ? ['0'] : [])])].filter((t) => !lifted.has(t));
}
/** The one record that belongs to the whole set of devices (not to a chat, tag or project). */
export const SET_PREFS_KEY = `${RECORD_PREFIX}set:prefs`;
/** What a key holds: 'chat' for a chat id, the record kind for a record key, null for a malformed record key. */
export function scopeOfKey(key: string): SettingScope | null {
  if (!isRecordKey(key)) return 'chat';
  if (key === SET_PREFS_KEY) return 'set';
  if (key.startsWith(RECORD_PREFIX + 'tag-def:') && key.length > RECORD_PREFIX.length + 8) return 'tag-def';
  if (key.startsWith(RECORD_PREFIX + 'project:') && key.length > RECORD_PREFIX.length + 8) return 'project';
  if (key.startsWith(RECORD_PREFIX + 'pref:') && key.length > RECORD_PREFIX.length + 5) return 'pref';
  if (/^rec:automation:[A-Za-z0-9_-]{1,80}$/.test(key)) return 'automation';
  return null;
}
/** The id or name after the record kind (`rec:tag-def:tag_x` -> `tag_x`), or null for a key that is not a record. */
export const recordIdOf = (key: string): string | null => { const m = /^rec:(?:tag-def|project):(.+)$/s.exec(key); return m ? m[1] : null; };
/** Does this field apply to this key? A field written under the wrong kind of key is ignored (it cannot mean anything there). */
export const fieldFits = (field: string, key: string): boolean => { const s = SETTING_FIELDS[field]; const scope = scopeOfKey(key); return !!s && !!scope && ([] as SettingScope[]).concat(s.scope).includes(scope); };

// WHY this list (2026-12-19, review: the old one rewrote people's own text): the person's own text must come out of the Mesh exactly as it went in, so only what is dangerous or invisible-by-design is dropped, never
// what real writing needs. KEPT on purpose: the zero-width joiner and non-joiner (👩‍💻 is a joiner sequence; Persian and Indic scripts need both), variation selectors (emoji vs text style), the left-to-right /
// right-to-left marks and the Arabic letter mark (Hebrew and Arabic text next to numbers or Latin words), and every ordinary space (a run of spaces is the author's own).
// DROPPED: control characters (a note keeps its line breaks and tabs), unpaired surrogates, private-use and line / paragraph separators, the bidi OVERRIDES / EMBEDDINGS / ISOLATES (they make text read in a different order than
// it is written, which is how a label is faked), zero-width space / word joiner / byte-order mark / Mongolian vowel separator (invisible text that is nothing but a hiding place), the blank-looking letters (Hangul and Braille fillers,
// Khmer inherent vowels) and the Unicode "tag" characters, except inside an emoji flag sequence (🏴 followed by tags), the only place they carry meaning.
const UNSAFE = /[\p{Cc}\p{Cs}\p{Co}\p{Zl}\p{Zp}\u202A-\u202E\u2066-\u2069\u200B\u2060\uFEFF\u180E\u115F\u1160\u17B4\u17B5\u2800\u3164\uFFA0]|(?<!\u{1F3F4}[\u{E0020}-\u{E007F}]*)[\u{E0000}-\u{E007F}]/gu;
function cleanSettingText(raw: string, spec: SettingSpec): string {
  const max = spec.max ?? 200;
  const body = (spec.multiline ? raw.replace(/\r\n?/g, '\n') : raw).replace(UNSAFE, (c) => (spec.multiline && (c === '\n' || c === '\t') ? c : ''));
  return Array.from(body).slice(0, max).join('');
}

/** The value a field would hold if `value` were written to it, or null when it could not be written at all. Lets a device ask "is what I hold already what the Mesh holds?" without rewriting its own text. */
export function cleanedSetting(field: string, value: unknown): SettingValue | null {
  try { return readSettingValue(field, value); } catch { return null; /* benign: not a value this field can hold: the caller treats it as different */ }
}

/** The cleaned value a field may hold, or a refusal. `unknown` = the field is not on the list (the caller keeps the entry and ignores it). */
export function readSettingValue(field: string, value: unknown): SettingValue {
  const spec = SETTING_FIELDS[field];
  if (!spec) throw new MeshCryptoError('malformed', 'setting: unknown field');
  if (spec.type === 'bool') {
    if (typeof value !== 'boolean') throw new MeshCryptoError('malformed', 'setting: bool');
    return value;
  }
  // WHY the raw length is bounded before cleaning: a hostile text is cut by character count after cleaning, but must not be allowed to be huge first
  if (typeof value !== 'string' || value.length > (spec.max ?? 200) * 4) throw new MeshCryptoError('malformed', 'setting: text');
  const clean = cleanSettingText(value, spec);
  if (!clean.trim() && !spec.allowEmpty) throw new MeshCryptoError('malformed', 'setting: empty');
  if (spec.oneOf && !spec.oneOf.includes(clean)) throw new MeshCryptoError('malformed', 'setting: not an allowed value');
  return clean;
}
