// What goes INSIDE a sealed frame for the replicator (plan section 2): seven kinds, each with a strict parser.
// Everything here is pure. A parser returns plain values or throws MeshCryptoError('malformed') (via `guard`), so hostile bytes never
// escape as a raw error and the link counts them as a rejection by name.
//
// WHY STRICT: these bodies come from a device that is on the roster but may be broken, out of date or hostile. Every count, length and
// text field has a fixed ceiling BEFORE anything is allocated from it, unknown fields are ignored (a newer build may add one; known fields are still type-checked), and hashes and signatures
// must be exactly their size. A claim in a body (a head, a count) schedules work and never proves anything (replicator.ts invariant 4).
import { CborValue, asArray, asBytes, asMap, asText, asUint } from '../crypto/cbor';
import { guard } from '../crypto/errors';
import { type MeshChatKind, MESH_CHAT_KINDS } from '../../../shared/mesh-chat-kind';
import { splitChatId } from '../transcript-place';

export const KIND_LINES = 'rep.lines';
export const KIND_SUM = 'rep.sum';
export const KIND_HEADS = 'rep.heads';
export const KIND_INTRO = 'rep.intro';
export const KIND_WANT = 'rep.want';
export const KIND_ACK = 'rep.ack';
export const KIND_NAK = 'rep.nak';
export const REPLICATOR_KINDS: ReadonlySet<string> = new Set([KIND_LINES, KIND_SUM, KIND_HEADS, KIND_INTRO, KIND_WANT, KIND_ACK, KIND_NAK]);
/** The one group the live lane (everything but `rep.lines`) travels in. Chat lines travel in a group per chat (replicator.ts chatGroup). */
export const GROUP_LIVE = 'rep.live';

// ---- limits (each one is a ceiling on what a parser will accept) ----
export const MAX_LINES_PER_FRAME = 256;
/** Payload bytes of lines in one frame. WHY 640 KiB: the sealed frame (CBOR, signature, AEAD, padding buckets) must stay under the relay's 1 MiB. */
export const PAYLOAD_BUDGET_BYTES = 640 * 1024;
/** One line larger than the budget travels alone, cut into parts of this size. */
export const PART_BYTES = 512 * 1024;
/** The most a single reassembled line may be (the store caps one append call too). */
export const MAX_LINE_BYTES = 64 * 1024 * 1024;
const MAX_PARTS = Math.ceil(MAX_LINE_BYTES / PART_BYTES);
const MAX_HEADS_PER_PAGE = 2000;
const MAX_VERSION_ID_BYTES = 64;
const MAX_PAGES = 64;

export type NakWhy = 'gap' | 'not-a-prefix' | 'unavailable' | 'disk-full' | 'unknown-version';
const NAK_WHYS: readonly NakWhy[] = ['gap', 'not-a-prefix', 'unavailable', 'disk-full', 'unknown-version'];
export type AdvertisedState = 'ok' | 'refilling' | 'damaged';
const STATES: readonly AdvertisedState[] = ['ok', 'refilling', 'damaged'];

export interface SignedHead { lines: number; hash: Buffer; sig: Buffer }
export interface LinesBody {
  version: Buffer;
  from: number;
  lines: Buffer[];
  head: SignedHead;
  part?: { index: number; of: number; totalBytes: number };
}
export interface HeadEntry { version: Buffer; lines: number; hash: Buffer; conversationHash: Buffer; stamp: number; state: AdvertisedState }
export interface HeadsBody { page: number; of: number; ask: boolean; heads: HeadEntry[]; /** only the versions that changed since the sender last spoke, not a page of its whole list */ changes?: boolean }
export interface IntroBody {
  version: Buffer; chatId: string; runtime: MeshChatKind; parent: Buffer | null; forkLine: number | null; forkHash: Buffer | null; token: string | null; writer: Buffer;
  /** Review 2, finding 4: a ROOT version's id is derived from the set, the chat, its writer and this nonce (directory.ts deriveRootId), so an announcement naming another writer for that id is invalid on its face. Null only in legacy (unbound) tests. */
  nonce?: Buffer | null;
  sig: Buffer;
}
/** `cover`: a writer-signed point the ASKER holds above its own head; a holder that has the lines but not that signature may serve up to it (finding 3). */
export interface WantBody { version: Buffer; haveLines: number; haveHash: Buffer; through: number | null; intro: boolean; cover: SignedHead | null; /** The person here has this chat open: serve it first. */ first?: boolean }
export interface AckBody { version: Buffer; lines: number; hash: Buffer; sig: Buffer }
export interface NakBody { version: Buffer; at: number; why: NakWhy; hashAtYourCount: Buffer | null }
/** `ask`: please answer with yours (a hello); the answer carries ask = false, so two devices exchange one pair and never loop. */
export interface SumBody { count: number; digest: Buffer; ask: boolean }

const ver = (v: unknown): Buffer => { const b = asBytes(v, 'version'); if (b.length < 1 || b.length > MAX_VERSION_ID_BYTES) throw new RangeError('version id size'); return b; };
const hash = (v: unknown, what: string): Buffer => asBytes(v, what, 32);
const oneOf = <T extends string>(v: unknown, set: readonly T[], what: string): T => { const s = asText(v, what, 32); if (!(set as readonly string[]).includes(s)) throw new RangeError(what); return s as T; };

// ---- lines ----
export const linesBody = (b: LinesBody): CborValue => ({
  v: b.version, from: b.from, lines: b.lines, head: { lines: b.head.lines, hash: b.head.hash, sig: b.head.sig },
  ...(b.part ? { part: { index: b.part.index, of: b.part.of, total: b.part.totalBytes } } : {}),
});
export function parseLinesBody(body: unknown): LinesBody {
  return guard(() => {
    const m = asMap(body, 'lines body');
    const lines = asArray(m.lines, 'lines', MAX_LINES_PER_FRAME).map((l) => asBytes(l, 'line'));
    if (lines.length === 0) throw new RangeError('no lines');
    const from = asUint(m.from, 'from');
    const h = asMap(m.head, 'head');
    const head = { lines: asUint(h.lines, 'head lines'), hash: hash(h.hash, 'head hash'), sig: asBytes(h.sig, 'head sig', 64) };
    let part: LinesBody['part'];
    if (m.part !== undefined) {
      const p = asMap(m.part, 'part');
      part = { index: asUint(p.index, 'part index', MAX_PARTS - 1), of: asUint(p.of, 'part of', MAX_PARTS), totalBytes: asUint(p.total, 'part total', MAX_LINE_BYTES) };
      if (part.of < 2 || part.index >= part.of || lines.length !== 1) throw new RangeError('part shape');
      if (part.totalBytes <= (part.of - 1) * PART_BYTES || part.totalBytes > part.of * PART_BYTES) throw new RangeError('part total');
    }
    // WHY here and not later: with a part the head names the line AFTER the whole line, so the arithmetic is the same either way.
    if (head.lines !== from + (part ? 1 : lines.length)) throw new RangeError('head does not equal from + lines');
    let bytes = 0;
    for (const l of lines) bytes += l.length;
    if (bytes > PAYLOAD_BUDGET_BYTES && !part) throw new RangeError('payload over budget');
    if (part && lines[0].length > PART_BYTES) throw new RangeError('part too large');
    return { version: ver(m.v), from, lines, head, ...(part ? { part } : {}) };
  });
}

// ---- sum / heads ----
export const sumBody = (b: SumBody): CborValue => ({ count: b.count, digest: b.digest, ask: b.ask });
export function parseSumBody(body: unknown): SumBody {
  return guard(() => {
    const m = asMap(body, 'sum body'); 
    if (typeof m.ask !== 'boolean') throw new RangeError('ask flag');
    return { count: asUint(m.count, 'count', 1 << 24), digest: hash(m.digest, 'digest'), ask: m.ask };
  });
}
export const headsBodyOf = (b: HeadsBody): CborValue => ({
  page: b.page, of: b.of, ask: b.ask, ...(b.changes ? { changes: true } : {}),
  heads: b.heads.map((h) => ({ v: h.version, lines: h.lines, hash: h.hash, conv: h.conversationHash, stamp: h.stamp, state: h.state })),
});
export function parseHeadsBody(body: unknown): HeadsBody {
  return guard(() => {
    const m = asMap(body, 'heads body');
    const of = asUint(m.of, 'of', MAX_PAGES);
    const page = asUint(m.page, 'page', MAX_PAGES);
    if (of < 1 || page >= of || typeof m.ask !== 'boolean') throw new RangeError('page numbers');
    const heads = asArray(m.heads, 'heads', MAX_HEADS_PER_PAGE).flatMap((v): HeadEntry[] => {
      const e = asMap(v, 'head entry');
      // WHY only this line is left out: a state a newer build added says nothing this one can act on, and the rest of the page does
      if (typeof e.state === 'string' && !(STATES as readonly string[]).includes(e.state)) return [];
      return [{ version: ver(e.v), lines: asUint(e.lines, 'lines'), hash: hash(e.hash, 'hash'), conversationHash: hash(e.conv, 'conv'), stamp: asUint(e.stamp, 'stamp', 0xffffffff), state: oneOf(e.state, STATES, 'state') }];
    });
    return { page, of, ask: m.ask, heads, ...(m.changes === true ? { changes: true } : {}) };
  });
}

// ---- intro ----
export const introBodyOf = (b: IntroBody): CborValue => ({
  v: b.version, chat: b.chatId, rt: b.runtime, parent: b.parent, forkLine: b.forkLine, forkHash: b.forkHash, token: b.token, writer: b.writer, nonce: b.nonce ?? null, sig: b.sig,
});
/** Announcements share a frame when there are many: one message per chat used up the relay's allowance for a device with hundreds. */
export const MAX_INTROS_PER_FRAME = 100;
export const introsBodyOf = (b: IntroBody[]): CborValue => ({ batch: b.map(introBodyOf) });
export function parseIntrosBody(body: unknown): IntroBody[] {
  if (!body || typeof body !== 'object' || !('batch' in body)) return [parseIntroBody(body)];
  return guard(() => {
    const m = asMap(body, 'intro batch');
    // WHY left out by itself, not with every other chat in the batch: a kind of chat a newer build added, and an id that is not a chat id (a hand-copied file here has one)
    const known = (v: unknown): boolean => {
      const { rt, chat } = (v ?? {}) as { rt?: unknown; chat?: unknown };
      return (typeof rt !== 'string' || (MESH_CHAT_KINDS as readonly string[]).includes(rt)) && (typeof chat !== 'string' || !!splitChatId(chat));
    };
    return asArray(m.batch, 'batch', MAX_INTROS_PER_FRAME).filter(known).map(parseIntroBody);
  });
}
export function parseIntroBody(body: unknown): IntroBody {
  return guard(() => {
    const m = asMap(body, 'intro body');
    const parent = m.parent === null ? null : ver(m.parent);
    const forkLine = m.forkLine === null ? null : asUint(m.forkLine, 'forkLine');
    const forkHash = m.forkHash === null ? null : hash(m.forkHash, 'forkHash');
    const token = m.token === null ? null : asText(m.token, 'token', 200);
    // WHY all-or-none: a child names its parent, the fork line, the chain value there and the takeover token together, or it is a root version.
    // (review 7: a root carries no token at all. The review-6 exception for a "recovered" root token is gone with wire recovery: an announcement that carries one is REJECTED here, like any other malformed one)
    if ((parent === null) !== (forkLine === null) || (parent === null) !== (forkHash === null) || (parent === null) !== (token === null)) throw new RangeError('fork fields');
    const chatId = asText(m.chat, 'chat', 256);
    if (!splitChatId(chatId)) throw new RangeError('chat id');   // it becomes a file name and a program argument
    return { version: ver(m.v), chatId, runtime: oneOf(m.rt, MESH_CHAT_KINDS, 'runtime'), parent, forkLine, forkHash, token, writer: asBytes(m.writer, 'writer', 16), nonce: m.nonce === null || m.nonce === undefined ? null : asBytes(m.nonce, 'nonce', 16), sig: asBytes(m.sig, 'sig', 64) };
  });
}

// ---- want / ack / nak ----
export const wantBodyOf = (b: WantBody): CborValue => ({ v: b.version, have: b.haveLines, hash: b.haveHash, through: b.through, intro: b.intro, ...(b.first ? { first: true } : {}), ...(b.cover ? { cover: { lines: b.cover.lines, hash: b.cover.hash, sig: b.cover.sig } } : {}) });
export function parseWantBody(body: unknown): WantBody {
  return guard(() => {
    const m = asMap(body, 'want body');
    if (typeof m.intro !== 'boolean') throw new RangeError('intro flag');
    let cover: SignedHead | null = null;
    if (m.cover !== undefined) { const c = asMap(m.cover, 'cover'); cover = { lines: asUint(c.lines, 'cover lines'), hash: hash(c.hash, 'cover hash'), sig: asBytes(c.sig, 'cover sig', 64) }; }
    return { version: ver(m.v), haveLines: asUint(m.have, 'have'), haveHash: hash(m.hash, 'hash'), through: m.through === null ? null : asUint(m.through, 'through'), intro: m.intro, cover, ...(m.first === true ? { first: true } : {}) };
  });
}
export const ackBodyOf = (b: AckBody): CborValue => ({ v: b.version, lines: b.lines, hash: b.hash, sig: b.sig });
export function parseAckBody(body: unknown): AckBody {
  return guard(() => { const m = asMap(body, 'ack body'); return { version: ver(m.v), lines: asUint(m.lines, 'lines'), hash: hash(m.hash, 'hash'), sig: asBytes(m.sig, 'sig', 64) }; });
}
export const nakBodyOf = (b: NakBody): CborValue => ({ v: b.version, at: b.at, why: b.why, mine: b.hashAtYourCount });
export function parseNakBody(body: unknown): NakBody {
  return guard(() => {
    const m = asMap(body, 'nak body');
    return { version: ver(m.v), at: asUint(m.at, 'at'), why: oneOf(m.why, NAK_WHYS, 'why'), hashAtYourCount: m.mine === null ? null : hash(m.mine, 'mine') };
  });
}

// ---- what a signature covers (one place, so signer and verifier cannot drift) ----
const LABEL = 'youcoded-mesh/v1/replicator/';
const u64 = (n: number): Buffer => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; };
const lenPrefixed = (b: Buffer): Buffer => Buffer.concat([Buffer.from([b.length]), b]);
/** The writer's statement "version `v` has `lines` lines and the chain value there is `hash`". */
export const headMessage = (version: Buffer, lines: number, hashRaw: Buffer): Buffer => Buffer.concat([Buffer.from(LABEL + 'head\0'), lenPrefixed(version), u64(lines), hashRaw]);
/** A holder's statement "I hold `lines` lines of `version`, chain value `hash`". The holder is part of what is signed. */
export const ackMessage = (holder: Buffer, version: Buffer, lines: number, hashRaw: Buffer): Buffer => Buffer.concat([Buffer.from(LABEL + 'ack\0'), lenPrefixed(holder), lenPrefixed(version), u64(lines), hashRaw]);
/** What the writer signs in an intro. Every field is covered, so a relayed intro cannot be altered by the relaying peer. */
export function introMessage(b: Omit<IntroBody, 'sig'>): Buffer {
  const t = (s: string | null): Buffer => (s === null ? Buffer.from([0]) : Buffer.concat([Buffer.from([1]), u64(Buffer.byteLength(s)), Buffer.from(s)]));
  const bytes = (x: Buffer | null): Buffer => (x === null ? Buffer.from([0]) : Buffer.concat([Buffer.from([1]), lenPrefixed(x)]));
  return Buffer.concat([Buffer.from(LABEL + 'intro\0'), lenPrefixed(b.version), t(b.chatId), t(b.runtime), bytes(b.parent), b.forkLine === null ? Buffer.from([0]) : Buffer.concat([Buffer.from([1]), u64(b.forkLine)]), bytes(b.forkHash), t(b.token), lenPrefixed(b.writer), bytes(b.nonce ?? null)]);
}
