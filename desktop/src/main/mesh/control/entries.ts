// Control entries (design 5.4, 6.2). Phase 2 kinds: `claim`, `summary`, `renamed`, `flag`, `segment`. Phase 5 (host changes) adds
// `takeover`, `relation`, `version`, `bound`, `talk-only`, `deleted`, `restored`; their MEANING is decide.ts.
// This file is PURE: it builds, signs, checks and reads entries. It stores nothing and sends nothing.
//
// An entry is the same signed envelope the device roster uses (crypto/roster.ts: id = SHA-256 of the content, signature over the id,
// `seen` = ids of the entries its author had seen), so there is ONE signing scheme in the Mesh, not two. What this file adds is the
// meaning of each `kind`'s body, with a strict reader for every one (hostile or broken members send these).
//
// Entries of a kind this build does not read (`witness`, or any later one) are STILL stored and passed on, so a device on an older build
// never blocks a newer one from reaching the others; the fold simply ignores them and counts them.
import { createHash } from 'node:crypto';
import type { CborValue } from '../crypto/cbor';
import { asArray, asBytes, asMap, asText, asUint } from '../crypto/cbor';
import { MeshCryptoError, guard } from '../crypto/errors';
import { verifyEntry, signEntry, encodeEntry, parseEntry, type SignedEntry, understood, unknownFits } from '../crypto/roster';
import type { DeviceIdentity } from '../crypto/identity';
import type { ControlEntry } from '../store';
import { SETTING_FIELDS, PERMISSION_MODES, UNREADABLE, readSettingValue, type SettingValue } from './settings';

const KIND_CLAIM = 'claim';
const KIND_SUMMARY = 'summary';
const KIND_RENAMED = 'renamed';
const KIND_FLAG = 'flag';
const KIND_SEGMENT = 'segment';
const KIND_TAKEOVER = 'takeover';
const KIND_RELATION = 'relation';
const KIND_VERSION = 'version';
const KIND_BOUND = 'bound';
const KIND_TALK_ONLY = 'talk-only';
const KIND_DELETED = 'deleted';
const KIND_RESTORED = 'restored';
const KIND_SETTING = 'setting';

const MAX_TITLE = 200;
const MAX_NAME = 120;
// WHY 96 and ':' allowed: a chat's tag is stored as the flag `tag:<tag id>` (ipc/session.ts tagFlagKey); a tag id is `tag_` + a 36-character id, so
// `tag:tag_...` is 45 characters and holds a ':'. The old 32-character limit refused EVERY tag change loudly ("couldn't tell the other devices"), on the
// running device and from a watching one. 96 fits the longest tag id the watch policy accepts (`tag_` + 80) with its prefix.
const MAX_FLAG_NAME = 96;
const MAX_MODEL = 80;
const MAX_PROJECT_ID = 256;
const MAX_PROJECT_DIR = 4096;

interface Head { segment: number; lines: number; hash: string }
// `hand-over`: written by the device that ran the chat (decide.ts takes it from no other); it is how a chat moves. The rest are written by the device taking it.
export const TAKEOVER_REASONS = ['chip', 'host-offline', 'host-removed', 'no-connection', 'hand-over'] as const;
type TakeoverReason = (typeof TAKEOVER_REASONS)[number];
/** Which of the two tails one device can owe for one takeover (design 5.4 rule 10c). */
/** The copy's COMBINE chain at the moment of the claim (combine-chain.ts): `rule` = which counting rule made it, `lines` = how many lines counted, `hash` = the chain value after them. */
export interface CombineHead { rule: number; lines: number; hash: string }
/** WHY `combine` is optional: claims written before combining existed, and claims of a copy that could not be read in full, carry none; they are compared by the raw chain as before. decide ignores a `combine` whose `rule` is not the current one. */
export interface ClaimBody { kind: 'claim'; host: string; ranHere: string | null; head: Head; combine?: CombineHead }
export interface SummaryBody { kind: 'summary'; title: string | null; projectId: string | null; /** the chat's folder on the device that wrote this, and its place inside project `projectId` */ projectDir?: string; projectRel?: string; projectName: string | null; lastLineAt: number; lines: number; replyEndLines: number; model: string | null }
export interface RenamedBody { kind: 'renamed'; title: string }
export interface FlagBody { kind: 'flag'; name: string; on: boolean }
export interface SegmentBody { kind: 'segment'; segment: number; previousHead: Head | null }
/** WHY `parent` is a list: a takeover names the host entry it takes over AND every host entry its own device wrote that is still a tip (rule 4). Empty only for `host-removed` (rule 9). */
export interface TakeoverBody { kind: 'takeover'; parent: string[]; to: string; segment: number; atLines: number; atHash: string; knowing: boolean; reason: TakeoverReason; /** hand-over only: the permission mode the chat had when it left */ mode?: string }
/** "a and b are host entries neither of which names the other as parent: is one a prefix of the other?" (rule 5). */
/** WHY `basis`: absent = the two heads' RAW chains were compared (the original rule). 'combine' = their `combine` heads were compared (design 5.4 rule 5, 5.1 combining), so invisible bookkeeping lines never count as a difference. Only two claims that both carry a current `combine` can be related this way, and only the host of the longer one may write it (decide.ts). */
export interface RelationBody { kind: 'relation'; a: string; b: string; prefix: boolean; basis?: 'combine' }
/** Never written by any rule (design 6.2 note); read strictly so a later build can give it a role. decide ignores it. */
interface VersionBody { kind: 'version'; from: string; atLines: number; deliberate: boolean; splitBy: string[] }
export interface BoundBody { kind: 'bound'; runtimeSessionId: string }
/** `version` null = the chat's main version (the chat id). */
export interface TalkOnlyBody { kind: 'talk-only'; on: boolean; version: string | null }
export interface DeletedBody { kind: 'deleted'; version: string | null }
export interface RestoredBody { kind: 'restored'; deleted: string }
/**
 * A named value the devices keep in step (settings.ts: the closed list of fields, each with its own reader and merge rule). `known` is false for a field this build does not have: the entry is kept and relayed, never read.
 * WHY a kind of its own and not one kind per field: every new field would otherwise be a new kind older builds cannot read; this way a field is one line in the list and an older build passes it on.
 */
export interface SettingBody { kind: 'setting'; field: string; value: SettingValue | null; known: boolean }
export type ParsedBody = SettingBody | ClaimBody | SummaryBody | RenamedBody | FlagBody | SegmentBody | TakeoverBody | RelationBody | VersionBody | BoundBody | TalkOnlyBody | DeletedBody | RestoredBody;

/** What a loud refusal is called, so a caller (and a test) can tell WHY an entry was not taken. */
export type RefusalWhy = 'malformed' | 'unknown-author' | 'bad-signature' | 'bad-body' | 'no-chat' | 'host-not-author';
export class ControlRefused extends Error {
  constructor(readonly why: RefusalWhy, detail = '') { super(`control entry refused: ${why}${detail ? ` (${detail})` : ''}`); this.name = 'ControlRefused'; }
}

// Text that comes from outside becomes a value in ONE place. Same character list as device names (crypto/roster.ts sanitizeDeviceName):
// control and format characters, bidi marks, zero-width and blank-looking letters are removed, spaces collapse.
const UNSAFE_CHARS = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}͏ᅟᅠ឴឵⠀ㅤﾠ]/gu;
function cleanText(raw: string, max: number): string {
  return Array.from(String(raw).replace(UNSAFE_CHARS, '').replace(/\p{Z}+/gu, ' ').trim()).slice(0, max).join('').trim();
}
const optText = (v: unknown, what: string, max: number): string | null => (v === null ? null : cleanText(asText(v, what, max * 4), max) || null);

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
const readHead = (v: unknown, what: string): Head => {
  const m = asMap(v, what);
  return { segment: asUint(m.segment, 'segment', 1 << 20), lines: asUint(m.lines, 'lines'), hash: hex(asBytes(m.hash, 'hash', 32)) };
};
const readCombine = (v: unknown): CombineHead => { const m = asMap(v, 'combine'); return { rule: asUint(m.rule, 'rule', 1 << 20), lines: asUint(m.lines, 'lines'), hash: hex(asBytes(m.hash, 'hash', 32)) }; };
const headValue = (h: Head): CborValue => ({ segment: h.segment, lines: h.lines, hash: Buffer.from(h.hash, 'hex') });
const id32 = (v: unknown, what: string): string => hex(asBytes(v, what, 32));
const idList = (v: unknown, what: string, max: number): string[] => asArray(v, what, max).map((x) => id32(x, what));
const optVersion = (v: unknown): string | null => (v === null ? null : id32(v, 'version'));
const MAX_PARENTS = 16;
const MAX_RUNTIME_ID = 128;

/** A value a newer build added to a known kind: the entry is kept and relayed, never acted on, and its chat says to update (needsUpdate). */
class NewerValue extends MeshCryptoError { constructor(what: string) { super('unsupported-version', what); } }
const strangeChoice = (field: string, value: unknown): boolean => { const c = SETTING_FIELDS[field]?.oneOf; return !!c && typeof value === 'string' && !c.includes(value); };
// WHY: an unknown mode would otherwise start the chat the taking device's own way, which may be looser
const handedMode = (m: string): string => (m === 'none' || PERMISSION_MODES.includes(m) ? m : UNREADABLE);
const HEAD_FIELDS = ['segment', 'lines', 'hash'];
/** The known fields of the maps inside a body: what else they hold counts as unknown too. */
const NESTED_FIELDS: Record<string, readonly string[]> = { head: HEAD_FIELDS, previousHead: HEAD_FIELDS, combine: ['rule', 'lines', 'hash'] };
/** The body fields that are read. A setting's value this build does not read counts as unknown data. */
function knownFields(e: SignedEntry): readonly string[] | undefined {
  const b = e.body as { field?: unknown; value?: unknown } | null;
  if (e.kind === KIND_SETTING && b && typeof b.field === 'string' && (!SETTING_FIELDS[b.field] || strangeChoice(b.field, b.value))) return ['field'];
  return BODY_FIELDS[e.kind];
}
/** The body fields this build knows, per kind (unknownFits). */
const BODY_FIELDS: Record<string, readonly string[]> = {
  [KIND_CLAIM]: ['host', 'ranHere', 'head', 'combine'],
  [KIND_SUMMARY]: ['title', 'projectId', 'projectName', 'projectDir', 'projectRel', 'lastLineAt', 'lines', 'replyEndLines', 'model'],
  [KIND_RENAMED]: ['title'], [KIND_FLAG]: ['name', 'on'], [KIND_SEGMENT]: ['segment', 'previousHead'],
  [KIND_TAKEOVER]: ['parent', 'to', 'segment', 'atLines', 'atHash', 'knowing', 'reason', 'mode'],
  [KIND_RELATION]: ['a', 'b', 'prefix', 'basis'], [KIND_VERSION]: ['from', 'atLines', 'deliberate', 'splitBy'], [KIND_BOUND]: ['runtimeSessionId'],
  [KIND_TALK_ONLY]: ['on', 'version'], [KIND_DELETED]: ['version'], [KIND_RESTORED]: ['deleted'], [KIND_SETTING]: ['field', 'value'],
};

/** Readers, one per kind: unknown fields are ignored, known ones are type-checked. A reader returns the cleaned body or throws MeshCryptoError('malformed'). */
const KIND_READERS: Record<string, (body: unknown) => ParsedBody> = {
  [KIND_CLAIM]: (b) => {
    const m = asMap(b, 'claim'); 
    const out: ClaimBody = { kind: 'claim', host: hex(asBytes(m.host, 'host', 16)), ranHere: m.ranHere === null ? null : hex(asBytes(m.ranHere, 'ranHere', 16)), head: readHead(m.head, 'head') };
    if (m.combine !== undefined) out.combine = readCombine(m.combine);
    return out;
  },
  [KIND_SUMMARY]: (b) => {
    const m = asMap(b, 'summary'); 
    return { kind: 'summary', title: optText(m.title, 'title', MAX_TITLE), projectId: m.projectId === null ? null : asText(m.projectId, 'projectId', MAX_PROJECT_ID), projectName: optText(m.projectName, 'projectName', MAX_NAME), lastLineAt: asUint(m.lastLineAt, 'lastLineAt'), lines: asUint(m.lines, 'lines'), replyEndLines: asUint(m.replyEndLines, 'replyEndLines'), model: optText(m.model, 'model', MAX_MODEL), ...(m.projectDir === undefined ? {} : { projectDir: asText(m.projectDir, 'projectDir', MAX_PROJECT_DIR) }), ...(m.projectRel === undefined ? {} : { projectRel: asText(m.projectRel, 'projectRel', MAX_PROJECT_DIR) }) };
  },
  [KIND_RENAMED]: (b) => {
    const m = asMap(b, 'renamed'); 
    const title = cleanText(asText(m.title, 'title', MAX_TITLE * 4), MAX_TITLE);
    // WHY refuse an empty name: "no name" would have to mean "go back to the summary's title", which the design has not decided; refusing is loud and reversible.
    if (!title) throw new MeshCryptoError('malformed', 'renamed: empty title');
    return { kind: 'renamed', title };
  },
  [KIND_FLAG]: (b) => {
    const m = asMap(b, 'flag'); 
    const name = asText(m.name, 'name', MAX_FLAG_NAME);
    if (!/^[A-Za-z0-9_:-]{1,96}$/.test(name)) throw new MeshCryptoError('malformed', 'flag name');
    if (typeof m.on !== 'boolean') throw new MeshCryptoError('malformed', 'flag on');
    return { kind: 'flag', name, on: m.on };
  },
  [KIND_SEGMENT]: (b) => { const m = asMap(b, 'segment'); return { kind: 'segment', segment: asUint(m.segment, 'segment', 1 << 20), previousHead: m.previousHead === null ? null : readHead(m.previousHead, 'previousHead') }; },
  [KIND_TAKEOVER]: (b) => {
    const m = asMap(b, 'takeover'); 
    const reason = asText(m.reason, 'reason', 16) as TakeoverReason;
    if (!TAKEOVER_REASONS.includes(reason)) throw new NewerValue('takeover reason');
    const parent = [...new Set(idList(m.parent, 'parent', MAX_PARENTS))].sort();
    // WHY: an empty parent list means "there was no host entry left to take over", which only a host-removed takeover can honestly say (rule 4).
    if (parent.length === 0 && reason !== 'host-removed') throw new MeshCryptoError('malformed', 'takeover: no parent');
    if (typeof m.knowing !== 'boolean') throw new MeshCryptoError('malformed', 'takeover knowing');
    return { kind: 'takeover', parent, to: hex(asBytes(m.to, 'to', 16)), segment: asUint(m.segment, 'segment', 1 << 20), atLines: asUint(m.atLines, 'atLines'), atHash: id32(m.atHash, 'atHash'), knowing: m.knowing, reason, ...(m.mode === undefined ? {} : { mode: handedMode(asText(m.mode, 'mode', 32)) }) };
  },
  [KIND_RELATION]: (b) => {
    const m = asMap(b, 'relation'); 
    const a = id32(m.a, 'a'); const bb = id32(m.b, 'b');
    if (a === bb) throw new MeshCryptoError('malformed', 'relation: a == b');
    if (typeof m.prefix !== 'boolean') throw new MeshCryptoError('malformed', 'relation prefix');
    if (m.basis === undefined) return { kind: 'relation', a, b: bb, prefix: m.prefix };
    if (typeof m.basis !== 'string') throw new MeshCryptoError('malformed', 'relation basis');
    if (m.basis !== 'combine') throw new NewerValue('relation basis');
    return { kind: 'relation', a, b: bb, prefix: m.prefix, basis: 'combine' };
  },
  [KIND_VERSION]: (b) => {
    const m = asMap(b, 'version'); 
    if (typeof m.deliberate !== 'boolean') throw new MeshCryptoError('malformed', 'version deliberate');
    return { kind: 'version', from: id32(m.from, 'from'), atLines: asUint(m.atLines, 'atLines'), deliberate: m.deliberate, splitBy: idList(m.splitBy, 'splitBy', MAX_PARENTS) };
  },
  [KIND_BOUND]: (b) => { const m = asMap(b, 'bound'); const id = asText(m.runtimeSessionId, 'runtimeSessionId', MAX_RUNTIME_ID); if (!id) throw new MeshCryptoError('malformed', 'bound: empty'); return { kind: 'bound', runtimeSessionId: id }; },
  [KIND_TALK_ONLY]: (b) => { const m = asMap(b, 'talk-only'); if (typeof m.on !== 'boolean') throw new MeshCryptoError('malformed', 'talk-only on'); return { kind: 'talk-only', on: m.on, version: optVersion(m.version) }; },
  [KIND_DELETED]: (b) => { const m = asMap(b, 'deleted'); return { kind: 'deleted', version: optVersion(m.version) }; },
  [KIND_RESTORED]: (b) => { const m = asMap(b, 'restored'); return { kind: 'restored', deleted: id32(m.deleted, 'deleted') }; },
  [KIND_SETTING]: (b) => {
    const m = asMap(b, 'setting'); 
    const field = asText(m.field, 'field', 48);
    if (!/^[A-Za-z0-9_]{1,48}$/.test(field)) throw new MeshCryptoError('malformed', 'setting field');
    // an unknown field: keep, relay, ignore (value is not read at all, so a later build's value shape can never make this build refuse it)
    if (!SETTING_FIELDS[field]) return { kind: 'setting', field, value: null, known: false };
    // a newer build's choice for a known setting: ignored like a setting it does not know, unless ignoring could loosen something (keepUnreadable)
    if (strangeChoice(field, m.value)) return SETTING_FIELDS[field].keepUnreadable ? { kind: 'setting', field, value: UNREADABLE, known: true } : { kind: 'setting', field, value: null, known: false };
    return { kind: 'setting', field, value: readSettingValue(field, m.value), known: true };
  },
};

/** The body of a kind this build reads, or null for a kind it does not read (kept and relayed, ignored by the fold). Throws on a malformed body of a known kind. */
function readBody(kind: string, body: unknown): ParsedBody | null {
  const r = KIND_READERS[kind];
  return r ? guard(() => r(body)) : null;
}

// ---- building bodies (the shapes the readers above accept) ----
export type NewEntry =
  | { kind: 'claim'; host: Buffer; ranHere?: Buffer | null; head: Head; combine?: CombineHead }
  | { kind: 'summary'; title?: string | null; projectId?: string | null; projectDir?: string; projectRel?: string; projectName?: string | null; lastLineAt: number; lines: number; replyEndLines?: number; model?: string | null }
  | { kind: 'renamed'; title: string }
  | { kind: 'flag'; name: string; on: boolean }
  | { kind: 'segment'; segment: number; previousHead?: Head | null }
  | { kind: 'takeover'; parent: string[]; to: Buffer; segment: number; atLines: number; atHash: string; knowing?: boolean; reason: TakeoverReason; mode?: string }
  | { kind: 'relation'; a: string; b: string; prefix: boolean; basis?: 'combine' }
  | { kind: 'version'; from: string; atLines: number; deliberate: boolean; splitBy?: string[] }
  | { kind: 'bound'; runtimeSessionId: string }
  | { kind: 'talk-only'; on: boolean; version?: string | null }
  | { kind: 'deleted'; version?: string | null }
  | { kind: 'restored'; deleted: string }
  | { kind: 'setting'; field: string; value: SettingValue };
const bytes32 = (h: string): Buffer => Buffer.from(h, 'hex');

function bodyValue(n: NewEntry): CborValue {
  switch (n.kind) {
    // WHY `combine` and `basis` are added only when present: every entry written without them keeps the exact bytes (and id) it always had
    case 'claim': return { host: n.host, ranHere: n.ranHere ?? null, head: headValue(n.head), ...(n.combine ? { combine: { rule: n.combine.rule, lines: n.combine.lines, hash: Buffer.from(n.combine.hash, 'hex') } } : {}) };
    case 'summary': return { title: n.title ? cleanText(n.title, MAX_TITLE) || null : null, projectId: n.projectId ?? null, projectName: n.projectName ? cleanText(n.projectName, MAX_NAME) || null : null, lastLineAt: n.lastLineAt, lines: n.lines, replyEndLines: n.replyEndLines ?? 0, model: n.model ? cleanText(n.model, MAX_MODEL) || null : null, ...(n.projectDir ? { projectDir: n.projectDir } : {}), ...(n.projectDir ? { projectRel: n.projectRel ?? '' } : {}) };
    case 'renamed': return { title: cleanText(n.title, MAX_TITLE) };
    case 'flag': return { name: n.name, on: n.on };
    case 'segment': return { segment: n.segment, previousHead: n.previousHead ? headValue(n.previousHead) : null };
    case 'takeover': return { parent: [...new Set(n.parent)].sort().map(bytes32), to: n.to, segment: n.segment, atLines: n.atLines, atHash: bytes32(n.atHash), knowing: n.knowing === true, reason: n.reason, ...(n.mode === undefined ? {} : { mode: n.mode }) };
    case 'relation': return { a: bytes32(n.a), b: bytes32(n.b), prefix: n.prefix, ...(n.basis ? { basis: n.basis } : {}) };
    case 'version': return { from: bytes32(n.from), atLines: n.atLines, deliberate: n.deliberate, splitBy: (n.splitBy ?? []).map(bytes32) };
    case 'bound': return { runtimeSessionId: n.runtimeSessionId };
    case 'talk-only': return { on: n.on, version: n.version ? bytes32(n.version) : null };
    case 'deleted': return { version: n.version ? bytes32(n.version) : null };
    case 'restored': return { deleted: bytes32(n.deleted) };
    case 'setting': return { field: n.field, value: readSettingValue(n.field, n.value) };
  }
}

/** A chat's summary as kept beside the log (beside.ts): read and cleaned like an entry's body; null when it does not read. */
export function summaryOf(v: unknown): SummaryBody | null {
  try { return readBody(KIND_SUMMARY, v as CborValue) as SummaryBody; } catch { return null; /* benign: another build's or a broken value: no summary */ }
}
export function summaryValue(n: Extract<NewEntry, { kind: 'summary' }>): CborValue { return bodyValue(n); }

/** Sign one entry for `chat`. `seen` is the log's current heads (fold.ts `headsOf`), which is what makes this entry LATER than everything its author has seen. */
export function makeEntry(identity: DeviceIdentity, chat: string, n: NewEntry, seen: Buffer[], at: number): SignedEntry {
  // WHY refuse here as well as on arrival: an entry this device would itself refuse must never be made, stored and sent.
  const e = signEntry(identity, { kind: n.kind, body: bodyValue(n), seen, at, chat });
  checkShape(e);
  return e;
}

/** Does this chat entry hold something this build must not act on (an unknown `must`, or a new value)? A new KIND or field is simply ignored.
 *  Only the entry counts, never which device wrote it (PROTOCOL.md "Versions"). */
export function isNewerEntry(e: SignedEntry): boolean {
  if (!understood(e)) return true;
  try { readBody(e.kind, e.body); return false; } catch (err) { return err instanceof NewerValue; }
}

/** Everything that does not need a roster: the chat, the body of a known kind, and that a claim names its own author as host. */
function checkShape(e: SignedEntry): ParsedBody | null {
  if (!e.chat) throw new ControlRefused('no-chat');
  let body: ParsedBody | null;
  if (!unknownFits(e, knownFields(e), NESTED_FIELDS)) throw new ControlRefused('bad-body', 'too many unknown fields');
  // WHY: a permission choice this build cannot read still stands in the way of an earlier, looser one, even where its chat ends up unmarked (a removed device's)
  if (!understood(e)) return e.kind === KIND_SETTING && (e.body as { field?: unknown } | null)?.field === 'permissionMode' ? { kind: 'setting', field: 'permissionMode', value: UNREADABLE, known: true } : null;
  try { body = readBody(e.kind, e.body); } catch (err) { if (err instanceof NewerValue) return null; throw new ControlRefused('bad-body', err instanceof Error ? err.message : 'body'); }
  // WHY: a `claim` says "this device hosts this chat". If any member could name another device as host, one device could make another the host of every chat.
  if (body?.kind === 'claim' && body.host !== hex(e.device)) throw new ControlRefused('host-not-author');
  // WHY the same for takeover: `to` is the new host; if any member could name another device there, one device could make another host every chat.
  // (a `hand-over` names another device: it counts only when its signer is the device giving the chat away, decide.ts)
  if (body?.kind === 'takeover' && body.reason !== 'hand-over' && body.to !== hex(e.device)) throw new ControlRefused('host-not-author');
  return body;
}

/**
 * Check an entry that arrived (from a frame, a peer's answer or the disk) and say what it is. The signer must be on the roster NOW (`signKeyFor` gives its
 * public key, or null for a device that is not in the set); a bad signature or a body that does not read is refused by name. Nothing is thrown quietly.
 * An entry a removed device wrote before its removal still counts (decide.ts, "a removed device's past"), so it is not refused here.
 */
export function openEntry(raw: Uint8Array, signKeyFor: (device: Buffer) => Buffer | null | undefined): { entry: SignedEntry; body: ParsedBody | null } {
  let entry: SignedEntry;
  try { entry = parseEntry(raw); } catch (err) { throw new ControlRefused('malformed', err instanceof Error ? err.message : 'entry'); }
  const key = signKeyFor(entry.device);
  if (!key) throw new ControlRefused('unknown-author', entry.device.toString('hex').slice(0, 8));
  if (!verifyEntry(entry, key)) throw new ControlRefused('bad-signature', entry.device.toString('hex').slice(0, 8));
  return { entry, body: checkShape(entry) };
}

/** Read an entry that is already stored: structure and body only (its signature was checked when it arrived). Throws ControlRefused if it no longer reads. */
export function readStored(raw: Uint8Array): { entry: SignedEntry; body: ParsedBody | null } {
  let entry: SignedEntry;
  try { entry = parseEntry(raw); } catch (err) { throw new ControlRefused('malformed', err instanceof Error ? err.message : 'entry'); }
  return { entry, body: checkShape(entry) };
}

/** The store's envelope for an entry: the canonical bytes, filed under their own SHA-256. `seen` is left empty on purpose (fold.ts holds back entries whose causes are missing). */
export function toStoreEntry(e: SignedEntry): ControlEntry {
  const body = encodeEntry(e);
  return { id: createHash('sha256').update(body).digest('hex'), chat: e.chat as string, seen: [], body };
}
