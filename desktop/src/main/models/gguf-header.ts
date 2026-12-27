// Reads a GGUF file's metadata table (never tensor data) so the estimator can size
// the KV cache from the model's real shape. Also reads over HTTP Range, because
// "will it fit?" is asked before downloading; the wanted keys sit in the first few
// KB while tokenizer arrays run past megabytes (probe-headers.mjs checks this).
// `contextBytesIsUpperBound` is set whenever anything is not fully understood.
import * as fs from 'fs';
import * as path from 'path';
import type { ReplySettings } from '../../shared/model-manager-types';

const MAGIC = 'GGUF';
// v2 and v3 lay out metadata identically (v1 used 32-bit lengths).
const SUPPORTED_VERSIONS = [2, 3];

export const CHUNK_BYTES = 1024 * 1024;
/** A header unresolved by here is reported as an upper bound. */
const MAX_HEADER_BYTES = 16 * CHUNK_BYTES;

// gguf_type → size in bytes; -1 = variable length.
const TYPE_SIZES: Record<number, number> = {
  0: 1, // uint8
  1: 1, // int8
  2: 2, // uint16
  3: 2, // int16
  4: 4, // uint32
  5: 4, // int32
  6: 4, // float32
  7: 1, // bool
  8: -1, // string
  9: -1, // array
  10: 8, // uint64
  11: 8, // int64
  12: 8, // float64
};
const T_BOOL = 7;
const T_STRING = 8;
const T_ARRAY = 9;

/** Everything else is skipped unallocated (the token arrays are huge). */
const WANTED = new Set([
  'block_count',
  'context_length',
  'embedding_length',
  'attention.head_count',
  'attention.head_count_kv',
  'attention.key_length',
  'attention.value_length',
  'attention.key_length_swa',
  'attention.value_length_swa',
  'attention.sliding_window',
  'attention.sliding_window_pattern',
  'attention.shared_kv_layers',
  'attention.recurrent_layers',
  'full_attention_interval',
  'nextn_predict_layers',
  // 0/absent = dense. MTP drafting is enabled only for dense models.
  'expert_count',
  // Hybrid models' recurrent layers hold state; these keys size it.
  'ssm.conv_kernel',
  'ssm.state_size',
  'ssm.inner_size',
  'ssm.group_count',
]);

/** The reply values a model file may recommend (llama.cpp reads the same keys, common.cpp). */
const SAMPLING_KEYS: ReadonlyMap<string, keyof ReplySettings> = new Map<string, keyof ReplySettings>([
  ['general.sampling.temp', 'temperature'], ['general.sampling.top_k', 'topK'], ['general.sampling.top_p', 'topP'],
  ['general.sampling.min_p', 'minP'], ['general.sampling.penalty_repeat', 'repeatPenalty'],
]);

/** `set_swa_pattern` dense_first architectures (llama.cpp src/models). Pinned in
 *  will-a-model-fit.test.ts. */
export const DENSE_FIRST_ARCHITECTURES = new Set(['cohere2moe', 'smallthinker', 'modern-bert']);

/** llama.cpp's default period when a file has a window but no pattern. An
 *  architecture missing here sets the upper-bound flag. */
export const SWA_PATTERN_DEFAULTS: Record<string, number> = {
  afmoe: 4,
  cohere2: 4,
  cohere2moe: 4,
  'exaone-moe': 4,
  exaone4: 4,
  gemma2: 2,
  gemma3: 6,
  gemma3n: 5,
  'gemma-embedding': 6,
  'gpt-oss': 2,
  llama4: 4,
  mellum: 4,
  'modern-bert': 3,
  olmo2: 4,
  plamo3: 8,
  smallthinker: 4,
};

/** llama.cpp overrides the file here: phi3 turns sliding off (period 1) even when
 *  the file advertises a window. */
const SWA_PATTERN_FIXED: Record<string, number> = { phi3: 1 };

/** llama.cpp enables SWA only at this layer count (exaone4.cpp). */
const SWA_LAYER_GATE: Record<string, number> = { exaone4: 64 };

/** Fields are null when the file lacks them, never a guessed default. */
export interface GgufHeader {
  architecture: string;
  blockCount: number | null;
  contextLength: number | null;
  /** `head_count(_kv)` may be a per-layer array (Gemma 4). The scalar is then the
   *  MAXIMUM, so scalar-only readers over-estimate. */
  headCount: number | null;
  headCountLayers: number[] | null;
  headCountKv: number | null;
  headCountKvLayers: number[] | null;
  embeddingLength: number | null;
  /** Explicit key_length/value_length, else embedding / head_count. */
  keyLength: number | null;
  valueLength: number | null;
  /** Gemma 4's sliding layers use half-width keys and values. */
  keyLengthSwa: number | null;
  valueLengthSwa: number | null;
  slidingWindow: number | null;
  /** "Every Nth layer is full attention". */
  slidingWindowPattern: number | null;
  /** Per-layer form of the same key; true = slides. */
  slidingWindowPatternLayers: boolean[] | null;
  /** Prefer `recurrentLayers`, which applies this and its override. */
  fullAttentionInterval: number | null;
  /** MTP blocks past the main stack: in blockCount, never recurrent. */
  nextnPredictLayers: number | null;
  /** true = recurrent layer, no attention KV. From `attention.recurrent_layers`
   *  (which llama.cpp prefers), else the interval. null = none or unknown. */
  recurrentLayers: boolean[] | null;
  /** Gemma 4: the last n layers reuse earlier KV. */
  sharedKvLayers: number | null;
  /** Recurrent-layer state shape (hybrids, all Qwen 3.x); real memory. */
  ssmConvKernel: number | null;
  ssmStateSize: number | null;
  ssmInnerSize: number | null;
  ssmGroupCount: number | null;
  expertCount: number | null;
  /** The file's own recommended reply values; absent when it carries none. */
  sampling?: Partial<ReplySettings>;
  /** true = slides; from the bool array, else period + dense-first. null = unknown. */
  slidingLayers: boolean[] | null;
  /** Present the figure as "up to". */
  contextBytesIsUpperBound: boolean;
  /** Offset just past the last architecture key; probe-headers.mjs keeps it inside
   *  one CHUNK_BYTES step. */
  archBytes: number;
}

/** llama.cpp `set_swa_pattern`, transcribed: n_pattern 0 = all slide, 1 = none. */
export function swaPatternMask(nLayers: number, nPattern: number, denseFirst: boolean): boolean[] {
  const out: boolean[] = [];
  for (let il = 0; il < nLayers; il++) {
    out.push(nPattern === 0 || (denseFirst ? il % nPattern !== 0 : il % nPattern < nPattern - 1));
  }
  return out;
}

// ---------------------------------------------------------------------------
// The pure parser
// ---------------------------------------------------------------------------

/** Not a failure: the loaders' signal to fetch another chunk. */
class TruncatedError extends Error {}
/** A value type we cannot measure, so cannot skip. */
class UnknownTypeError extends Error {}

class Cursor {
  offset = 0;
  private buf: Buffer;

  // No parameter property: test-engine imports this under Node's type stripping.
  constructor(buf: Buffer) { this.buf = buf; }

  private need(n: number): number {
    if (this.offset + n > this.buf.length) throw new TruncatedError();
    const at = this.offset;
    this.offset += n;
    return at;
  }

  u32(): number { return this.buf.readUInt32LE(this.need(4)); }

  // u64 as a number is exact below 2^53; need() catches malformed sizes.
  u64(): number { return Number(this.buf.readBigUInt64LE(this.need(8))); }

  str(): string {
    const len = this.u64();
    const at = this.need(len);
    return this.buf.toString('utf8', at, at + len);
  }

  /** null when skipped or not numeric/bool. */
  value(type: number, keep: boolean): number | boolean | string | (number | boolean)[] | null {
    const size = TYPE_SIZES[type];
    if (size === undefined) throw new UnknownTypeError(`GGUF value type ${type}`);
    if (size > 0) {
      const at = this.need(size);
      if (!keep) return null;
      switch (type) {
        case 0: return this.buf.readUInt8(at);
        case 1: return this.buf.readInt8(at);
        case 2: return this.buf.readUInt16LE(at);
        case 3: return this.buf.readInt16LE(at);
        case 4: return this.buf.readUInt32LE(at);
        case 5: return this.buf.readInt32LE(at);
        case 6: return this.buf.readFloatLE(at);
        case T_BOOL: return this.buf.readUInt8(at) !== 0;
        case 10: return Number(this.buf.readBigUInt64LE(at));
        case 11: return Number(this.buf.readBigInt64LE(at));
        case 12: return this.buf.readDoubleLE(at);
        default: return null;
      }
    }
    if (type === T_STRING) {
      const s = this.str();
      return keep ? s : null;
    }
    // Only other variable type: element type, count, elements.
    if (type !== T_ARRAY) throw new UnknownTypeError(`GGUF value type ${type}`);
    const elemType = this.u32();
    // Refuse nested arrays: a crafted file could overflow the stack.
    if (elemType === T_ARRAY) throw new UnknownTypeError('a nested GGUF array');
    const count = this.u64();
    const elemSize = TYPE_SIZES[elemType];
    if (elemSize === undefined) throw new UnknownTypeError(`GGUF array element type ${elemType}`);
    if (!keep && elemSize > 0) {
      // Fixed-width arrays are skipped without fetching them.
      this.need(elemSize * count);
      return null;
    }
    const out: (number | boolean)[] = [];
    for (let i = 0; i < count; i++) {
      const v = this.value(elemType, keep);
      if (typeof v === 'boolean' || typeof v === 'number') out.push(v);
    }
    // Only number/bool arrays are used; other kept arrays come back empty.
    return keep ? out : null;
  }
}

export interface GgufParseResult {
  header: GgufHeader;
  complete: boolean;
}

function emptyHeader(architecture: string): GgufHeader {
  return {
    architecture,
    blockCount: null, contextLength: null,
    headCount: null, headCountLayers: null, headCountKv: null, headCountKvLayers: null,
    embeddingLength: null, keyLength: null, valueLength: null,
    keyLengthSwa: null, valueLengthSwa: null, slidingWindow: null,
    slidingWindowPattern: null, slidingWindowPatternLayers: null,
    fullAttentionInterval: null, nextnPredictLayers: null,
    recurrentLayers: null, sharedKvLayers: null, slidingLayers: null,
    ssmConvKernel: null, ssmStateSize: null, ssmInnerSize: null, ssmGroupCount: null, expertCount: null,
    contextBytesIsUpperBound: false, archBytes: 0,
  };
}

/** Parse as much of the table as `buf` holds. Throws only if it is not a supported
 *  GGUF; anything else returns a header flagged as an upper bound. */
export function parseGgufHeader(buf: Buffer): GgufParseResult {
  if (buf.length < 8) throw new Error(`Not a GGUF file: only ${buf.length} bytes to read.`);
  const magic = buf.toString('ascii', 0, 4);
  if (magic !== MAGIC) throw new Error(`Not a GGUF file: expected the magic "${MAGIC}", found ${JSON.stringify(magic)}.`);
  const version = buf.readUInt32LE(4);
  if (!SUPPORTED_VERSIONS.includes(version)) {
    throw new Error(`Unsupported GGUF version ${version} — this reader understands versions ${SUPPORTED_VERSIONS.join(' and ')}.`);
  }

  const cur = new Cursor(buf);
  cur.offset = 8;
  const h = emptyHeader('');
  const raw = new Map<string, number | boolean | string | (number | boolean)[]>();
  let kvCount = 0;
  let complete = false;
  // All WANTED keys are in the FIRST run of architecture keys (later runs exist, far
  // past the tokenizer). Once that run has ended, running out of bytes is fine.
  let sawArchKey = false;
  let archRunEnded = false;
  let archKeysEnd = 0;

  try {
    cur.u64(); // tensor count; the tensor table is never read
    kvCount = cur.u64();
    for (let i = 0; i < kvCount; i++) {
      const key = cur.str();
      const type = cur.u32();
      if (key === 'general.architecture') {
        const v = cur.value(type, true);
        h.architecture = typeof v === 'string' ? v : '';
        // Without a string architecture there is no key prefix.
        if (typeof v !== 'string') h.contextBytesIsUpperBound = true;
        continue;
      }
      const prefix = h.architecture ? `${h.architecture}.` : null;
      const isArchKey = prefix !== null && key.startsWith(prefix);
      if (isArchKey) sawArchKey = true;
      else if (sawArchKey) archRunEnded = true;
      const suffix = isArchKey ? key.slice(prefix.length) : '';
      const reply = SAMPLING_KEYS.get(key);
      const keep = isArchKey && WANTED.has(suffix);
      const v = cur.value(type, keep || reply !== undefined);
      // float32 reads back as 0.949999988…: four places is what the file meant.
      if (reply && typeof v === 'number' && Number.isFinite(v)) (h.sampling ??= {})[reply] = Math.round(v * 1e4) / 1e4;
      if (keep && v !== null) raw.set(suffix, v);
      if (isArchKey) archKeysEnd = cur.offset;
    }
    complete = true;
  } catch (e) {
    if (e instanceof UnknownTypeError) {
      // Cannot walk past an unmeasurable value.
      h.contextBytesIsUpperBound = true;
    } else if (e instanceof TruncatedError) {
      // Fine if the architecture run is behind us; else fetch more.
      if (archRunEnded) complete = true;
    } else {
      throw e;
    }
  }

  h.archBytes = archKeysEnd || cur.offset;
  applyRaw(h, raw);
  // Exported, so a direct caller must not get a half-read header marked exact.
  if (!complete) h.contextBytesIsUpperBound = true;
  return { header: h, complete };
}

function num(h: GgufHeader, raw: Map<string, unknown>, suffix: string): number | null {
  if (!raw.has(suffix)) return null;
  const v = raw.get(suffix);
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  // Present but not a usable type: flag, don't drop.
  h.contextBytesIsUpperBound = true;
  return null;
}

/** llama.cpp's `get_key_or_arr`: one number or one per layer. */
function numOrLayers(h: GgufHeader, raw: Map<string, unknown>, suffix: string): { scalar: number | null; layers: number[] | null } {
  if (!raw.has(suffix)) return { scalar: null, layers: null };
  const v = raw.get(suffix);
  if (typeof v === 'number' && Number.isFinite(v)) return { scalar: v, layers: null };
  if (Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === 'number' && Number.isFinite(x))) {
    const layers = v as number[];
    const uniform = layers.every((x) => x === layers[0]);
    return uniform ? { scalar: layers[0], layers: null } : { scalar: Math.max(...layers), layers };
  }
  h.contextBytesIsUpperBound = true;
  return { scalar: null, layers: null };
}

function applyRaw(h: GgufHeader, raw: Map<string, number | boolean | string | (number | boolean)[]>): void {
  h.blockCount = num(h, raw, 'block_count');
  h.contextLength = num(h, raw, 'context_length');
  const heads = numOrLayers(h, raw, 'attention.head_count');
  h.headCount = heads.scalar;
  h.headCountLayers = heads.layers;
  // llama.cpp seeds head_count_kv from head_count.
  const kvHeads = numOrLayers(h, raw, 'attention.head_count_kv');
  h.headCountKv = kvHeads.scalar ?? h.headCount;
  h.headCountKvLayers = kvHeads.layers ?? (kvHeads.scalar === null ? h.headCountLayers : null);
  // A short per-layer array would give NaN; drop it for the scalar (the max).
  const shortArray = (a: number[] | null) => a !== null && h.blockCount !== null && a.length !== h.blockCount;
  if (shortArray(h.headCountLayers) || shortArray(h.headCountKvLayers)) {
    h.headCountLayers = null;
    h.headCountKvLayers = null;
    h.contextBytesIsUpperBound = true;
  }
  h.embeddingLength = num(h, raw, 'embedding_length');
  h.keyLengthSwa = num(h, raw, 'attention.key_length_swa');
  h.valueLengthSwa = num(h, raw, 'attention.value_length_swa');
  h.slidingWindow = num(h, raw, 'attention.sliding_window');
  h.fullAttentionInterval = num(h, raw, 'full_attention_interval');
  h.nextnPredictLayers = num(h, raw, 'nextn_predict_layers');
  h.sharedKvLayers = num(h, raw, 'attention.shared_kv_layers');
  h.ssmConvKernel = num(h, raw, 'ssm.conv_kernel');
  h.ssmStateSize = num(h, raw, 'ssm.state_size');
  h.ssmInnerSize = num(h, raw, 'ssm.inner_size');
  h.ssmGroupCount = num(h, raw, 'ssm.group_count');
  h.expertCount = num(h, raw, 'expert_count');

  // Divide by the SMALLEST head count: the max would give the narrowest head and
  // under-count. A per-layer head count makes the width an estimate, so flag it.
  const divisor = h.headCountLayers ? Math.min(...h.headCountLayers) : h.headCount;
  const fallback = h.embeddingLength !== null && divisor ? h.embeddingLength / divisor : null;
  const explicitK = num(h, raw, 'attention.key_length');
  const explicitV = num(h, raw, 'attention.value_length');
  h.keyLength = explicitK ?? fallback;
  h.valueLength = explicitV ?? fallback;
  if (h.headCountLayers !== null && (explicitK === null || explicitV === null)) {
    h.contextBytesIsUpperBound = true;
  }

  // A scalar period, or (Gemma 4) a per-layer bool array.
  const pattern = raw.get('attention.sliding_window_pattern');
  if (typeof pattern === 'number') {
    h.slidingWindowPattern = pattern;
  } else if (Array.isArray(pattern) && pattern.length > 0 && pattern.every((x) => typeof x === 'boolean')) {
    h.slidingWindowPatternLayers = pattern as boolean[];
  } else if (pattern !== undefined) {
    h.contextBytesIsUpperBound = true;
  }

  h.slidingLayers = resolveSlidingLayers(h);
  h.recurrentLayers = resolveRecurrentLayers(h, raw.get('attention.recurrent_layers'));
}

/** As llama.cpp qwen35.cpp: `attention.recurrent_layers` first, else the interval. */
function resolveRecurrentLayers(h: GgufHeader, fromFile: unknown): boolean[] | null {
  if (fromFile !== undefined) {
    const ok = Array.isArray(fromFile) && fromFile.length > 0 && fromFile.every((x) => typeof x === 'boolean');
    if (!ok) {
      // Unreadable shape: count all as attention (over-counts) and flag it.
      h.contextBytesIsUpperBound = true;
      return null;
    }
    const flags = fromFile as boolean[];
    if (h.blockCount !== null && flags.length !== h.blockCount) {
      h.contextBytesIsUpperBound = true;
      return null;
    }
    return flags;
  }
  // Only from a stated interval: assuming llama.cpp's Qwen default elsewhere would
  // invent recurrent layers and under-count.
  const interval = h.fullAttentionInterval;
  if (interval === null || interval <= 0 || h.blockCount === null) return null;
  // The trailing MTP blocks are never recurrent.
  const mainLayers = h.blockCount - (h.nextnPredictLayers ?? 0);
  return Array.from({ length: h.blockCount }, (_, il) => il < mainLayers && (il + 1) % interval !== 0);
}

function resolveSlidingLayers(h: GgufHeader): boolean[] | null {
  const layers = h.blockCount;
  if (h.slidingWindowPatternLayers) {
    // The array is the answer, but must cover every layer.
    if (layers !== null && h.slidingWindowPatternLayers.length !== layers) {
      h.contextBytesIsUpperBound = true;
      return null;
    }
    return h.slidingWindowPatternLayers;
  }
  if (layers === null || layers <= 0) return null;

  // Off-gate sizes have no sliding layers: exact, not an upper bound.
  const gate = SWA_LAYER_GATE[h.architecture];
  if (gate !== undefined && layers !== gate) return null;

  const fixed = SWA_PATTERN_FIXED[h.architecture];
  if (fixed !== undefined) return swaPatternMask(layers, fixed, DENSE_FIRST_ARCHITECTURES.has(h.architecture));

  const denseFirst = DENSE_FIRST_ARCHITECTURES.has(h.architecture);
  if (h.slidingWindowPattern !== null) return swaPatternMask(layers, h.slidingWindowPattern, denseFirst);

  // Window but no pattern: use the architecture's built-in period, or don't guess.
  if (h.slidingWindow === null || h.slidingWindow <= 0) return null;
  const period = SWA_PATTERN_DEFAULTS[h.architecture];
  if (period === undefined) {
    h.contextBytesIsUpperBound = true;
    return null;
  }
  return swaPatternMask(layers, period, denseFirst);
}

// ---------------------------------------------------------------------------
// The two loaders
// ---------------------------------------------------------------------------

type ChunkReader = (offset: number, length: number) => Promise<Buffer>;

/** Reads CHUNK_BYTES steps until satisfied; shared so the stop rule is single. */
async function loadInChunks(read: ChunkReader, totalBytes: number | null): Promise<GgufHeader> {
  let buf: Buffer = Buffer.alloc(0);
  for (;;) {
    const chunk = await read(buf.length, CHUNK_BYTES);
    if (chunk.length === 0) break; // EOF
    buf = buf.length === 0 ? chunk : Buffer.concat([buf, chunk]);
    const { header, complete } = parseGgufHeader(buf);
    if (complete) return header;
    if (buf.length >= MAX_HEADER_BYTES || (totalBytes !== null && buf.length >= totalBytes)) {
      // Keep what was read, flagged.
      header.contextBytesIsUpperBound = true;
      return header;
    }
  }
  const { header } = parseGgufHeader(buf);
  header.contextBytesIsUpperBound = true;
  return header;
}

export async function readLocalGgufHeader(filePath: string): Promise<GgufHeader> {
  const fd = await fs.promises.open(filePath, 'r');
  try {
    const size = (await fd.stat()).size;
    return await loadInChunks(async (offset, length) => {
      const want = Math.min(length, Math.max(0, size - offset));
      if (want === 0) return Buffer.alloc(0);
      const out = Buffer.alloc(want);
      const { bytesRead } = await fd.read(out, 0, want, offset);
      return out.subarray(0, bytesRead);
    }, size);
  } finally {
    await fd.close();
  }
}

type FetchLike = (url: string, init?: any) => Promise<{
  ok: boolean; status: number;
  headers: { get: (name: string) => string | null };
  arrayBuffer: () => Promise<ArrayBuffer>;
}>;

const FETCH_TIMEOUT_MS = 15_000;

/** Range requests; normally just one. */
export async function fetchRemoteGgufHeader(url: string, fetchImpl: FetchLike = fetch as any): Promise<GgufHeader> {
  return loadInChunks(async (offset, length) => {
    const end = offset + length - 1;
    const res = await fetchImpl(url, {
      headers: { Range: `bytes=${offset}-${end}` },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    // 416 = past end of file.
    if (res.status === 416) return Buffer.alloc(0);
    if (!res.ok) throw new Error(`Could not read this model's header from Hugging Face: HTTP ${res.status}.`);
    if (res.status !== 206) {
      // Server ignored Range: refuse before reading, or a multi-GB body OOMs the main
      // process. A missing content-length is refused too.
      const advertised = res.headers.get('content-length');
      const len = advertised === null ? NaN : Number(advertised);
      if (!Number.isFinite(len) || len <= 0 || len > MAX_HEADER_BYTES) {
        throw new Error(
          `Could not read this model's header: the server ignored the range request ` +
          `(HTTP ${res.status}, ${advertised === null ? 'no content-length' : `${advertised} bytes`}).`,
        );
      }
    }
    // The chunk reader wants a Buffer over a plain ArrayBuffer.
    return Buffer.from(new Uint8Array(await res.arrayBuffer()));
  }, null);
}

// ---------------------------------------------------------------------------
// The cache
// ---------------------------------------------------------------------------

const CACHE_FILE = 'gguf-headers-cache.json';
// Bump when header fields change (v3 added sampling).
const CACHE_VERSION = 3;

interface CacheEntry { stamp: string; header: GgufHeader }
interface CacheFile { version: number; entries: Record<string, CacheEntry> }

/** The default quant's sha, so a re-upload is re-read. */
export function hfHeaderStamp(sha256: string | null): string { return `sha:${sha256 ?? 'none'}`; }
export function localHeaderStamp(mtimeMs: number): string { return `mtime:${Math.round(mtimeMs)}`; }

/** One parsed header per model, in userData, to avoid refetching. Best-effort. */
export class GgufHeaderCache {
  private cachePath: string;
  private data: CacheFile | null = null;

  constructor(cacheDir: string) {
    this.cachePath = path.join(cacheDir, CACHE_FILE);
  }

  private load(): CacheFile {
    if (this.data) return this.data;
    try {
      const parsed = JSON.parse(fs.readFileSync(this.cachePath, 'utf8'));
      if (parsed?.version === CACHE_VERSION && parsed.entries && typeof parsed.entries === 'object') {
        this.data = { version: CACHE_VERSION, entries: parsed.entries };
        return this.data;
      }
    } catch { /* absent or corrupt — start empty */ }
    this.data = { version: CACHE_VERSION, entries: {} };
    return this.data;
  }

  /** null if absent or `stamp` differs. */
  get(id: string, stamp: string): GgufHeader | null {
    const entry = this.load().entries[id];
    return entry && entry.stamp === stamp ? entry.header : null;
  }

  /** One entry per model. */
  set(id: string, stamp: string, header: GgufHeader): void {
    const data = this.load();
    data.entries[id] = { stamp, header };
    try {
      fs.mkdirSync(path.dirname(this.cachePath), { recursive: true });
      fs.writeFileSync(this.cachePath, JSON.stringify(data));
    } catch { /* cache write is best-effort */ }
  }
}
