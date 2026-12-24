// Mesh project files: what goes INSIDE a sealed frame (design 6.3 `bundle-chunk`, and the "tip" message of 5.7 "Safety").
// Pure. Every parser returns plain values or throws MeshCryptoError('malformed') (via `guard`), so hostile bytes never escape as a raw error
// and the link counts them as a rejection by name. Every size has a ceiling BEFORE anything is allocated from it, unknown fields are refused,
// and a claim in a body (a tip, a count) schedules work and proves nothing.
import { CborValue, asBytes, asMap, asText, asUint } from '../crypto/cbor';
import { guard } from '../crypto/errors';

export const KIND_TIP = 'files.tip';
export const KIND_CHUNK = 'files.bundle-chunk';
/** LIVE (never durable): "I was told you hold `tip` but I do not, and have not for a while: send it again." The repair for a bundle the carrier said it stored and then lost (project.ts onWant). */
export const KIND_WANT = 'files.want';
/** LIVE (never durable): "of that bundle I hold these pieces" (and `done` once it was whole, checked and taken in). The sender's pace and its resume: it sends only the pieces this says are missing. */
export const KIND_HAVE = 'files.bundle-have';
/** A large file (files/large.ts) is pulled piece by piece: "piece N of the file with this fingerprint", answered with the bytes, or `gone` when this device no longer has that exact file. */
export const KIND_LARGE_GET = 'files.large-get';
export const KIND_LARGE_PIECE = 'files.large-piece';
export const FILES_KINDS: ReadonlySet<string> = new Set([KIND_TIP, KIND_CHUNK, KIND_WANT, KIND_HAVE, KIND_LARGE_GET, KIND_LARGE_PIECE]);
/** WHY 768 KiB: a sealed frame stays under the relay's 1 MiB, and the relay counts messages, not bytes. */
export const LARGE_PIECE_BYTES = 768 * 1024;

/** One piece's payload. WHY 240 KiB: every sealed frame is padded up to a power of two (crypto/frames.ts), and a 256 KiB piece plus its few hundred bytes of wrapping padded to 512 KiB, doubling what went over
 *  the wire. 240 KiB plus wrapping stays inside the 256 KiB bucket (about 262 KB sealed), far under the relay's 1 MiB message limit (worker MAX_FRAME_BYTES). The third live run's 512 KiB pieces padded to 1 MiB each. */
export const CHUNK_BYTES = 240 * 1024;
/** Pieces in flight at once (the same window as the copy lane): the sender sends the next one only as the receiver reports it holds the earlier ones. */
export const SEND_WINDOW = 6;
/** The most a single bundle may be on this device; a bigger one is refused loudly. */
export const DEFAULT_MAX_BUNDLE_BYTES = 256 * 1024 * 1024;
const MAX_PROJECT_ID = 64;
const SHA1_HEX = /^[0-9a-f]{40}$/;

/** "My head is `tip`, which holds `count` commits." `ack`: this is an answer; answers are never answered (so two devices exchange one pair and never loop). */
export interface TipBody { project: string; tip: string; count: number; ack: boolean; /** this device rebuilt its history after losing it and has not yet taken another device's in (project.ts: rejoin) */ rejoin?: boolean }
// WHY the flag is left out unless true: the usual frame is unchanged
export const tipBody = (b: TipBody): CborValue => ({ project: b.project, tip: b.tip, count: b.count, ack: b.ack, ...(b.rejoin ? { rejoin: true } : {}) });
export function parseTipBody(body: unknown): TipBody {
  return guard(() => {
    const m = asMap(body, 'tip body'); 
    if (typeof m.ack !== 'boolean') throw new RangeError('ack flag');
    if (m.rejoin !== undefined && m.rejoin !== true) throw new RangeError('rejoin flag');
    const tip = asText(m.tip, 'tip', 40); if (!SHA1_HEX.test(tip)) throw new RangeError('tip id');
    return { project: projectId(m.project), tip, count: asUint(m.count, 'count', 1 << 28), ack: m.ack, ...(m.rejoin ? { rejoin: true } : {}) };
  });
}

export interface WantBody { project: string; tip: string }
export const wantBody = (b: WantBody): CborValue => ({ project: b.project, tip: b.tip });
export function parseWantBody(body: unknown): WantBody {
  return guard(() => {
    const m = asMap(body, 'want body'); 
    const tip = asText(m.tip, 'tip', 40); if (!SHA1_HEX.test(tip)) throw new RangeError('tip id');
    return { project: projectId(m.project), tip };
  });
}

/** One piece of an incremental bundle. `bundle` names the transfer, `sha` is the SHA-256 of the WHOLE bundle (checked after assembly), `newTip`
 *  and `baseTip` say what it carries and what it assumes the receiver has. */
export interface ChunkBody { project: string; bundle: Buffer; index: number; of: number; total: number; sha: Buffer; newTip: string; baseTip: string | null; bytes: Buffer }
export const chunkBody = (b: ChunkBody): CborValue => ({ project: b.project, bundle: b.bundle, index: b.index, of: b.of, total: b.total, sha: b.sha, newTip: b.newTip, baseTip: b.baseTip, bytes: b.bytes });
export function parseChunkBody(body: unknown, maxBundleBytes = DEFAULT_MAX_BUNDLE_BYTES): ChunkBody {
  return guard(() => {
    const m = asMap(body, 'chunk body'); 
    const maxParts = Math.ceil(maxBundleBytes / CHUNK_BYTES);
    const of = asUint(m.of, 'of', maxParts); const index = asUint(m.index, 'index', maxParts - 1);
    const total = asUint(m.total, 'total', maxBundleBytes);
    const bytes = asBytes(m.bytes, 'bytes');
    if (of < 1 || index >= of || bytes.length > CHUNK_BYTES || bytes.length === 0) throw new RangeError('chunk shape');
    // the declared sizes must agree with each other, so a hostile count cannot reserve more than it will ever send
    if (total <= (of - 1) * CHUNK_BYTES || total > of * CHUNK_BYTES) throw new RangeError('total does not fit the parts');
    if (index < of - 1 && bytes.length !== CHUNK_BYTES) throw new RangeError('short middle part');
    if (index === of - 1 && bytes.length !== total - (of - 1) * CHUNK_BYTES) throw new RangeError('last part size');
    const newTip = asText(m.newTip, 'newTip', 40); if (!SHA1_HEX.test(newTip)) throw new RangeError('newTip id');
    let baseTip: string | null = null;
    if (m.baseTip !== null && m.baseTip !== undefined) { baseTip = asText(m.baseTip, 'baseTip', 40); if (!SHA1_HEX.test(baseTip)) throw new RangeError('baseTip id'); }
    return { project: projectId(m.project), bundle: asBytes(m.bundle, 'bundle id', 16), index, of, total, sha: asBytes(m.sha, 'sha', 32), newTip, baseTip, bytes };
  });
}

function projectId(v: unknown): string {
  const s = asText(v, 'project', MAX_PROJECT_ID);
  if (!/^[A-Za-z0-9_.:-]{1,64}$/.test(s)) throw new RangeError('project id');
  return s;
}

/** What the receiver holds of one bundle: `have` is a bit per piece (bit i of byte i>>3), `done` says the whole bundle was assembled and checked. */
export interface HaveBody { project: string; bundle: Buffer; have: Buffer; done: boolean }
export const haveBody = (b: HaveBody): CborValue => ({ project: b.project, bundle: b.bundle, have: b.have, done: b.done });
export function parseHaveBody(body: unknown, maxBundleBytes = DEFAULT_MAX_BUNDLE_BYTES): HaveBody {
  return guard(() => {
    const m = asMap(body, 'have body'); 
    if (typeof m.done !== 'boolean') throw new RangeError('done flag');
    const have = asBytes(m.have, 'have'); if (have.length > Math.ceil(Math.ceil(maxBundleBytes / CHUNK_BYTES) / 8)) throw new RangeError('have size');
    return { project: projectId(m.project), bundle: asBytes(m.bundle, 'bundle id', 16), have, done: m.done };
  });
}

/** `at` / `len`: a smaller piece than the whole LARGE_PIECE_BYTES one `index` names, for a slow link (inside that piece). An older app ignores both and sends the whole piece. */
export interface LargeGetBody { project: string; sha: string; index: number; at?: number; len?: number }
export function parseLargeGetBody(body: unknown): LargeGetBody {
  return guard(() => { const m = asMap(body, 'large get'); const sha = asText(m.sha, 'sha', 64); if (!/^[0-9a-f]{64}$/.test(sha)) throw new RangeError('sha'); return { project: asText(m.project, 'project', 64), sha, index: asUint(m.index, 'index', 1 << 26), ...(m.at !== undefined ? { at: asUint(m.at, 'at', (1 << 26) * LARGE_PIECE_BYTES), len: asUint(m.len, 'len', LARGE_PIECE_BYTES) } : {}) }; }) as LargeGetBody;
}
export interface LargePieceBody { project: string; sha: string; index: number; /** echoes the asked `at`: the bytes start there (absent: at the start of piece `index`, the whole of it) */ at?: number; /** absent: this device does not have that file, or with `later` has it and cannot send it just now */ bytes?: Buffer; later?: boolean }
export function parseLargePieceBody(body: unknown): LargePieceBody {
  return guard(() => {
    const m = asMap(body, 'large piece'); const get = parseLargeGetBody({ project: m.project, sha: m.sha, index: m.index });
    const at = m.at === undefined ? {} : { at: asUint(m.at, 'at', (1 << 26) * LARGE_PIECE_BYTES) };
    const bytes = m.bytes === undefined ? undefined : asBytes(m.bytes, 'bytes'); if (bytes && bytes.length > LARGE_PIECE_BYTES) throw new RangeError('piece size');
    return { ...get, ...at, ...(bytes ? { bytes } : {}), ...(m.later === true ? { later: true } : {}) };
  }) as LargePieceBody;
}
