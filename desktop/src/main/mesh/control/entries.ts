// Control entries, Phase 2 subset (design 5.4, 6.2): `claim`, `summary`, `renamed`, `flag`, `segment`.
// This file is PURE: it builds, signs, checks and reads entries. It stores nothing and sends nothing.
//
// An entry is the same signed envelope the device roster uses (crypto/roster.ts: id = SHA-256 of the content, signature over the id,
// `seen` = ids of the entries its author had seen), so there is ONE signing scheme in the Mesh, not two. What this file adds is the
// meaning of each `kind`'s body, with a strict reader for every one (hostile or broken members send these).
//
// FOR PHASE 5: add a kind by adding a reader to KIND_READERS and a case to fold.ts. Entries of a kind this build does not read (the
// Phase 5 kinds listed in RESERVED_KINDS, or any later one) are STILL stored and passed on, so a device on an older build never
// blocks a newer one from reaching the others; the fold simply ignores them and counts them.
import { createHash } from 'node:crypto';
import type { CborValue } from '../crypto/cbor';
import { asBytes, asMap, asText, asUint, onlyKeys } from '../crypto/cbor';
import { MeshCryptoError, guard } from '../crypto/errors';
import { verifyEntry, signEntry, encodeEntry, parseEntry, type SignedEntry } from '../crypto/roster';
import type { DeviceIdentity } from '../crypto/identity';
import type { ControlEntry } from '../store';

export const KIND_CLAIM = 'claim';
export const KIND_SUMMARY = 'summary';
export const KIND_RENAMED = 'renamed';
export const KIND_FLAG = 'flag';
export const KIND_SEGMENT = 'segment';
/** Read by this build. */
export const PHASE2_KINDS: readonly string[] = [KIND_CLAIM, KIND_SUMMARY, KIND_RENAMED, KIND_FLAG, KIND_SEGMENT];
/** Named by the design, built in Phase 5: stored and relayed, never interpreted here. */
export const RESERVED_KINDS: readonly string[] = ['takeover', 'released', 'relation', 'version', 'bound', 'talk-only', 'deleted', 'restored', 'format', 'witness'];

export const MAX_TITLE = 200;
export const MAX_NAME = 120;
const MAX_FLAG_NAME = 32;
const MAX_MODEL = 80;
const MAX_PROJECT_ID = 256;

export interface Head { segment: number; lines: number; hash: string }
export interface ClaimBody { kind: 'claim'; host: string; ranHere: string | null; head: Head }
export interface SummaryBody { kind: 'summary'; title: string | null; projectId: string | null; projectName: string | null; lastLineAt: number; lines: number; replyEndLines: number; model: string | null }
export interface RenamedBody { kind: 'renamed'; title: string }
export interface FlagBody { kind: 'flag'; name: string; on: boolean }
export interface SegmentBody { kind: 'segment'; segment: number; previousHead: Head | null }
export type ParsedBody = ClaimBody | SummaryBody | RenamedBody | FlagBody | SegmentBody;

/** What a loud refusal is called, so a caller (and a test) can tell WHY an entry was not taken. */
export type RefusalWhy = 'malformed' | 'unknown-author' | 'bad-signature' | 'bad-body' | 'no-chat' | 'host-not-author';
export class ControlRefused extends Error {
  constructor(readonly why: RefusalWhy, detail = '') { super(`control entry refused: ${why}${detail ? ` (${detail})` : ''}`); this.name = 'ControlRefused'; }
}

// Text that comes from outside becomes a value in ONE place. Same character list as device names (crypto/roster.ts sanitizeDeviceName):
// control and format characters, bidi marks, zero-width and blank-looking letters are removed, spaces collapse.
const UNSAFE_CHARS = /[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Zl}\p{Zp}͏ᅟᅠ឴឵⠀ㅤﾠ]/gu;
export function cleanText(raw: string, max: number): string {
  return Array.from(String(raw).replace(UNSAFE_CHARS, '').replace(/\p{Z}+/gu, ' ').trim()).slice(0, max).join('').trim();
}
const optText = (v: unknown, what: string, max: number): string | null => (v === null ? null : cleanText(asText(v, what, max * 4), max) || null);

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
const readHead = (v: unknown, what: string): Head => {
  const m = asMap(v, what);
  onlyKeys(m, ['segment', 'lines', 'hash'], what);
  return { segment: asUint(m.segment, 'segment', 1 << 20), lines: asUint(m.lines, 'lines'), hash: hex(asBytes(m.hash, 'hash', 32)) };
};
const headValue = (h: Head): CborValue => ({ segment: h.segment, lines: h.lines, hash: Buffer.from(h.hash, 'hex') });

/** Strict readers, one per kind. A reader returns the cleaned body or throws MeshCryptoError('malformed'). */
const KIND_READERS: Record<string, (body: unknown) => ParsedBody> = {
  [KIND_CLAIM]: (b) => { const m = asMap(b, 'claim'); onlyKeys(m, ['host', 'ranHere', 'head'], 'claim'); return { kind: 'claim', host: hex(asBytes(m.host, 'host', 16)), ranHere: m.ranHere === null ? null : hex(asBytes(m.ranHere, 'ranHere', 16)), head: readHead(m.head, 'head') }; },
  [KIND_SUMMARY]: (b) => {
    const m = asMap(b, 'summary'); onlyKeys(m, ['title', 'projectId', 'projectName', 'lastLineAt', 'lines', 'replyEndLines', 'model'], 'summary');
    return { kind: 'summary', title: optText(m.title, 'title', MAX_TITLE), projectId: m.projectId === null ? null : asText(m.projectId, 'projectId', MAX_PROJECT_ID), projectName: optText(m.projectName, 'projectName', MAX_NAME), lastLineAt: asUint(m.lastLineAt, 'lastLineAt'), lines: asUint(m.lines, 'lines'), replyEndLines: asUint(m.replyEndLines, 'replyEndLines'), model: optText(m.model, 'model', MAX_MODEL) };
  },
  [KIND_RENAMED]: (b) => {
    const m = asMap(b, 'renamed'); onlyKeys(m, ['title'], 'renamed');
    const title = cleanText(asText(m.title, 'title', MAX_TITLE * 4), MAX_TITLE);
    // WHY refuse an empty name: "no name" would have to mean "go back to the summary's title", which the design has not decided; refusing is loud and reversible.
    if (!title) throw new MeshCryptoError('malformed', 'renamed: empty title');
    return { kind: 'renamed', title };
  },
  [KIND_FLAG]: (b) => {
    const m = asMap(b, 'flag'); onlyKeys(m, ['name', 'on'], 'flag');
    const name = asText(m.name, 'name', MAX_FLAG_NAME);
    if (!/^[A-Za-z0-9_-]{1,32}$/.test(name)) throw new MeshCryptoError('malformed', 'flag name');
    if (typeof m.on !== 'boolean') throw new MeshCryptoError('malformed', 'flag on');
    return { kind: 'flag', name, on: m.on };
  },
  [KIND_SEGMENT]: (b) => { const m = asMap(b, 'segment'); onlyKeys(m, ['segment', 'previousHead'], 'segment'); return { kind: 'segment', segment: asUint(m.segment, 'segment', 1 << 20), previousHead: m.previousHead === null ? null : readHead(m.previousHead, 'previousHead') }; },
};

/** The body of a kind this build reads, or null for a kind it does not read (kept and relayed, ignored by the fold). Throws on a malformed body of a known kind. */
export function readBody(kind: string, body: unknown): ParsedBody | null {
  const r = KIND_READERS[kind];
  return r ? guard(() => r(body)) : null;
}

// ---- building bodies (the shapes the readers above accept) ----
export type NewEntry =
  | { kind: 'claim'; host: Buffer; ranHere?: Buffer | null; head: Head }
  | { kind: 'summary'; title?: string | null; projectId?: string | null; projectName?: string | null; lastLineAt: number; lines: number; replyEndLines?: number; model?: string | null }
  | { kind: 'renamed'; title: string }
  | { kind: 'flag'; name: string; on: boolean }
  | { kind: 'segment'; segment: number; previousHead?: Head | null };

export function bodyValue(n: NewEntry): CborValue {
  switch (n.kind) {
    case 'claim': return { host: n.host, ranHere: n.ranHere ?? null, head: headValue(n.head) };
    case 'summary': return { title: n.title ? cleanText(n.title, MAX_TITLE) || null : null, projectId: n.projectId ?? null, projectName: n.projectName ? cleanText(n.projectName, MAX_NAME) || null : null, lastLineAt: n.lastLineAt, lines: n.lines, replyEndLines: n.replyEndLines ?? 0, model: n.model ? cleanText(n.model, MAX_MODEL) || null : null };
    case 'renamed': return { title: cleanText(n.title, MAX_TITLE) };
    case 'flag': return { name: n.name, on: n.on };
    case 'segment': return { segment: n.segment, previousHead: n.previousHead ? headValue(n.previousHead) : null };
  }
}

/** Sign one entry for `chat`. `seen` is the log's current heads (fold.ts `headsOf`), which is what makes this entry LATER than everything its author has seen. */
export function makeEntry(identity: DeviceIdentity, chat: string, n: NewEntry, seen: Buffer[], at: number): SignedEntry {
  // WHY refuse here as well as on arrival: an entry this device would itself refuse must never be made, stored and sent.
  const e = signEntry(identity, { kind: n.kind, body: bodyValue(n), seen, at, chat });
  checkShape(e);
  return e;
}

/** Everything that does not need a roster: the chat, the body of a known kind, and that a claim names its own author as host. */
function checkShape(e: SignedEntry): ParsedBody | null {
  if (!e.chat) throw new ControlRefused('no-chat');
  let body: ParsedBody | null;
  try { body = readBody(e.kind, e.body); } catch (err) { throw new ControlRefused('bad-body', err instanceof Error ? err.message : 'body'); }
  // WHY: a `claim` says "this device hosts this chat". If any member could name another device as host, one device could make another the host of every chat.
  if (body?.kind === 'claim' && body.host !== hex(e.device)) throw new ControlRefused('host-not-author');
  return body;
}

/**
 * Check an entry that arrived (from a frame, a peer's answer or the disk) and say what it is. The signer must be on the roster NOW (`signKeyFor` gives its
 * public key, or null for a device that is not in the set); a bad signature or a body that does not read is refused by name. Nothing is thrown quietly.
 * Phase 5 adds the rule "an entry by a removed device is void unless inside the cut-off"; that is a fold decision on stored entries, not a refusal here.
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
