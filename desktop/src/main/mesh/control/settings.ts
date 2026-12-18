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
export type SettingScope = 'chat' | 'tag-def' | 'project';
export interface SettingSpec {
  scope: SettingScope;
  type: 'text' | 'bool';
  /** Longest text, in characters (after cleaning). */
  max?: number;
  /** An empty text is a real value (a cleared note / description); otherwise empty is refused. */
  allowEmpty?: boolean;
  /** Text may have line breaks (a note, a description); otherwise it is one line. */
  multiline?: boolean;
  /** Text that must be exactly one of these (an effort level, a permission mode). WHY strict: a member of the set must not be able to put anything else where a mode is read. */
  oneOf?: readonly string[];
  /** Text that must match this whole pattern (a mode named by the head it was sealed at: `<lines>:<mode>`). */
  pattern?: RegExp;
  /** 'newest': the edit made later wins (concurrent edits: the later signed time, then the lower id). 'sticky': once any device says true, it is true for good (a stop, a removal, a delete never un-happens by a stale edit). */
  merge: 'newest' | 'sticky';
}

/** Claude Code's effort levels (the same list the picker offers). */
export const EFFORT_LEVELS: readonly string[] = ['low', 'medium', 'high', 'max', 'auto'];
/** Both vocabularies of permission mode: Claude Code chats (the badge's names) and assistant chats. */
export const PERMISSION_MODES: readonly string[] = ['normal', 'auto-accept', 'plan', 'auto', 'bypass', 'ask', 'auto-edit', 'full-auto'];
const SEALED_MODE = /^\d{1,9}:(normal|auto-accept|plan|auto|bypass|ask|auto-edit|full-auto)$/;

/** WHY these numbers: the note limit is the app's own (session:set-note refuses more than 8000); the project description limit is PROJECT_DESCRIPTION_MAX (shared/artifacts/types.ts, 200, copied here so the Mesh imports nothing of the app). */
export const SETTING_FIELDS: Readonly<Record<string, SettingSpec>> = {
  // a chat's note (conversations/store-core.ts note + noteUpdatedAt: newest wins on its own clock)
  note: { scope: 'chat', type: 'text', max: 8000, allowEmpty: true, multiline: true, merge: 'newest' },
  // a tag's definition (conversations/tag-registry-core.ts: label, colour and archived merge per field, newest wins; a delete must propagate, never resurrect)
  label: { scope: 'tag-def', type: 'text', max: 120, merge: 'newest' },
  color: { scope: 'tag-def', type: 'text', max: 40, merge: 'newest' },
  archived: { scope: 'tag-def', type: 'bool', merge: 'newest' },
  deleted: { scope: 'tag-def', type: 'bool', merge: 'sticky' },
  // a project (sync-spaces/project-registry.ts: displayName and description each on their own clock; `stopped` dominates; a removal is a marker that is only ever added)
  displayName: { scope: 'project', type: 'text', max: 100, merge: 'newest' },
  description: { scope: 'project', type: 'text', max: 200, allowEmpty: true, multiline: true, merge: 'newest' },
  stopped: { scope: 'project', type: 'bool', merge: 'sticky' },
  removed: { scope: 'project', type: 'bool', merge: 'sticky' },
  // a chat's effort level and Fast mode (Claude Code chats only; per chat since 2026-12-18, so they move with the chat and show right on a watching device)
  effort: { scope: 'chat', type: 'text', max: 10, oneOf: EFFORT_LEVELS, merge: 'newest' },
  fast: { scope: 'chat', type: 'bool', merge: 'newest' },
  // a chat's permission mode as the device running it last knew it (only ever USED to start a chat when nothing was sealed, and then never looser than the starting device's own default)
  permissionMode: { scope: 'chat', type: 'text', max: 16, oneOf: PERMISSION_MODES, merge: 'newest' },
  // the mode the chat had at the moment it was handed over, named by the head it was sealed at: `<lines>:<mode>`. WHY the lines: the taker uses it only for the seal it is taking over, so an older (and looser) one from an earlier move can never apply
  sealedMode: { scope: 'chat', type: 'text', max: 32, pattern: SEALED_MODE, merge: 'newest' },
};

/** The reserved key of a personal record (where a chat id would go). WHY `rec:` and not a chat-looking id: a chat id is `<runtime>:<id>`; this prefix never is one, so no chat can ever be mistaken for a record or the reverse. */
const RECORD_PREFIX = 'rec:';
export const isRecordKey = (key: string): boolean => key.startsWith(RECORD_PREFIX);
export const tagKey = (id: string): string => `${RECORD_PREFIX}tag-def:${id}`;
export const projectKey = (name: string): string => `${RECORD_PREFIX}project:${name}`;
/** What a key holds: 'chat' for a chat id, the record kind for a record key, null for a malformed record key. */
export function scopeOfKey(key: string): SettingScope | null {
  if (!isRecordKey(key)) return 'chat';
  if (key.startsWith(RECORD_PREFIX + 'tag-def:') && key.length > RECORD_PREFIX.length + 8) return 'tag-def';
  if (key.startsWith(RECORD_PREFIX + 'project:') && key.length > RECORD_PREFIX.length + 8) return 'project';
  return null;
}
/** The id or name after the record kind (`rec:tag-def:tag_x` -> `tag_x`), or null for a key that is not a record. */
export const recordIdOf = (key: string): string | null => { const m = /^rec:(?:tag-def|project):(.+)$/s.exec(key); return m ? m[1] : null; };
/** Does this field apply to this key? A field written under the wrong kind of key is ignored (it cannot mean anything there). */
export const fieldFits = (field: string, key: string): boolean => { const s = SETTING_FIELDS[field]; return !!s && s.scope === scopeOfKey(key); };

// Same character list as entries.ts cleanText (control and format characters, bidi marks, zero-width and blank-looking letters), except that a multi-line text keeps its line breaks and tabs.
const UNSAFE = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}͏ᅟᅠ឴឵⠀ㅤﾠ]/gu;
function cleanSettingText(raw: string, spec: SettingSpec): string {
  const max = spec.max ?? 200;
  const keepBreaks = (s: string): string => s.replace(UNSAFE, (c) => (spec.multiline && (c === '\n' || c === '\t') ? c : ''));
  const body = spec.multiline ? keepBreaks(raw.replace(/\r\n?/g, '\n')) : keepBreaks(raw).replace(/\p{Z}+/gu, ' ');
  return Array.from(spec.multiline ? body : body.trim()).slice(0, max).join('');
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
  if (!clean && !spec.allowEmpty) throw new MeshCryptoError('malformed', 'setting: empty');
  if (spec.oneOf && !spec.oneOf.includes(clean)) throw new MeshCryptoError('malformed', 'setting: not an allowed value');
  if (spec.pattern && !spec.pattern.test(clean)) throw new MeshCryptoError('malformed', 'setting: wrong shape');
  return clean;
}
