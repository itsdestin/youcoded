// Mesh project files: what goes INSIDE a sealed frame (design 6.3 `bundle-chunk`, and the "tip" message of 5.7 "Safety").
// Pure. Every parser returns plain values or throws MeshCryptoError('malformed') (via `guard`), so hostile bytes never escape as a raw error
// and the link counts them as a rejection by name. Every size has a ceiling BEFORE anything is allocated from it, unknown fields are refused,
// and a claim in a body (a tip, a count) schedules work and proves nothing.
import { CborValue, asBytes, asMap, asText, asUint, onlyKeys } from '../crypto/cbor';
import { guard } from '../crypto/errors';

export const KIND_TIP = 'files.tip';
export const KIND_CHUNK = 'files.bundle-chunk';
/** LIVE (never durable): "I was told you hold `tip` but I do not, and have not for a while: send it again." The repair for a bundle the carrier said it stored and then lost (project.ts onWant). */
export const KIND_WANT = 'files.want';
export const FILES_KINDS: ReadonlySet<string> = new Set([KIND_TIP, KIND_CHUNK, KIND_WANT]);

/** One chunk's payload. WHY 512 KiB: the sealed frame (CBOR, signature, AEAD, padding buckets) must stay under the relay's 1 MiB (replicator PART_BYTES). */
export const CHUNK_BYTES = 512 * 1024;
/** The most a single bundle may be on this device; a bigger one is refused loudly. */
export const DEFAULT_MAX_BUNDLE_BYTES = 256 * 1024 * 1024;
const MAX_PROJECT_ID = 64;
const SHA1_HEX = /^[0-9a-f]{40}$/;

/** "My head is `tip`, which holds `count` commits." `ack`: this is an answer; answers are never answered (so two devices exchange one pair and never loop). */
export interface TipBody { project: string; tip: string; count: number; ack: boolean }
export const tipBody = (b: TipBody): CborValue => ({ project: b.project, tip: b.tip, count: b.count, ack: b.ack });
export function parseTipBody(body: unknown): TipBody {
  return guard(() => {
    const m = asMap(body, 'tip body'); onlyKeys(m, ['project', 'tip', 'count', 'ack'], 'tip body');
    if (typeof m.ack !== 'boolean') throw new RangeError('ack flag');
    const tip = asText(m.tip, 'tip', 40); if (!SHA1_HEX.test(tip)) throw new RangeError('tip id');
    return { project: projectId(m.project), tip, count: asUint(m.count, 'count', 1 << 28), ack: m.ack };
  });
}

export interface WantBody { project: string; tip: string }
export const wantBody = (b: WantBody): CborValue => ({ project: b.project, tip: b.tip });
export function parseWantBody(body: unknown): WantBody {
  return guard(() => {
    const m = asMap(body, 'want body'); onlyKeys(m, ['project', 'tip'], 'want body');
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
    const m = asMap(body, 'chunk body'); onlyKeys(m, ['project', 'bundle', 'index', 'of', 'total', 'sha', 'newTip', 'baseTip', 'bytes'], 'chunk body');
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
