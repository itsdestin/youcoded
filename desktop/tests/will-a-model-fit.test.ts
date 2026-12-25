// "Will this local model fit on my computer?" — from the bytes of the model file to the verdict a person sees.
// Two halves of one journey: the file's header is read (gguf-header), then the memory it needs is added up and
// compared with what the machine has (fit-estimator). The wrong answer in either half turns "tight" into "fits".
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Only execFileSync is replaced (the default `vm_stat` reader); everything else in child_process is real.
const { mockExecFileSync } = vi.hoisted(() => ({ mockExecFileSync: vi.fn() }));
vi.mock('child_process', async (orig) => ({
  ...(await orig() as any),
  execFileSync: (...args: any[]) => mockExecFileSync(...args),
}));

import {
  estimateFit, checkDiskSpace, checkMemoryForLoad, kvCacheBytes, contextLengthFor,
  poolFromDevices, availableMemoryBytes, isResident, WORKING_HEADROOM_BYTES, VM_STAT_TIMEOUT_MS,
  type MemoryCheckInputs,
} from '../src/main/models/fit-estimator';
import {
  parseGgufHeader, swaPatternMask, readLocalGgufHeader, fetchRemoteGgufHeader,
  GgufHeaderCache, hfHeaderStamp, localHeaderStamp,
  DENSE_FIRST_ARCHITECTURES, SWA_PATTERN_DEFAULTS, CHUNK_BYTES, type GgufHeader,
} from '../src/main/models/gguf-header';
import { T, buildGguf, u32, u64, str } from './helpers/gguf-fixture';
import type { Kv } from './helpers/gguf-fixture';

const GB = 1024 ** 3;
const MIB = 1024 ** 2;
const U = T.u32;

// ---------------------------------------------------------------------------
// Part 1: reading the model file's header
// ---------------------------------------------------------------------------

/** A tokenizer tail big enough that one 1 MB read cannot walk past it (the real Gemma 4 file has 262,144 tokens). */
function tokenizerTail(): Kv[] {
  return [
    { key: 'tokenizer.ggml.model', type: T.string, value: 'gemma4' },
    { key: 'tokenizer.ggml.tokens', type: T.array, elemType: T.string, value: Array.from({ length: 30_000 }, (_, i) => `tok-${i}`.padEnd(64, 'x')) },
    { key: 'tokenizer.ggml.token_type', type: T.array, elemType: T.i32, value: Array.from({ length: 30_000 }, () => 1) },
  ];
}

// The real Gemma 4 E2B header, key for key (read out of a real copy): 35 layers, every 5th full attention,
// half-width keys/values on the sliding layers, 20 layers that store no KV of their own.
const GEMMA4_PATTERN = Array.from({ length: 35 }, (_, i) => (i + 1) % 5 !== 0);
function gemma4Kvs(): Kv[] {
  return [
    { key: 'general.architecture', type: T.string, value: 'gemma4' },
    { key: 'general.name', type: T.string, value: 'Gemma-4-E2B-It' },
    { key: 'general.tags', type: T.array, elemType: T.string, value: ['unsloth', 'any-to-any'] },
    { key: 'gemma4.block_count', type: T.u32, value: 35 },
    { key: 'gemma4.context_length', type: T.u32, value: 131072 },
    { key: 'gemma4.embedding_length', type: T.u32, value: 1536 },
    // The real file writes this per-layer array too; it must be walked past.
    { key: 'gemma4.feed_forward_length', type: T.array, elemType: T.i32, value: Array.from({ length: 35 }, (_, i) => (i < 15 ? 6144 : 12288)) },
    { key: 'gemma4.attention.head_count', type: T.u32, value: 8 },
    { key: 'gemma4.attention.head_count_kv', type: T.u32, value: 1 },
    { key: 'gemma4.attention.key_length', type: T.u32, value: 512 },
    { key: 'gemma4.attention.value_length', type: T.u32, value: 512 },
    { key: 'gemma4.attention.sliding_window', type: T.u32, value: 512 },
    { key: 'gemma4.attention.shared_kv_layers', type: T.u32, value: 20 },
    { key: 'gemma4.attention.sliding_window_pattern', type: T.array, elemType: T.bool, value: GEMMA4_PATTERN },
    { key: 'gemma4.attention.key_length_swa', type: T.u32, value: 256 },
    { key: 'gemma4.attention.value_length_swa', type: T.u32, value: 256 },
  ];
}

type E = [suffix: string, type: number, value: any, elemType?: number];
const hdr = (arch: string, entries: E[]) => parseGgufHeader(buildGguf([
  { key: 'general.architecture', type: T.string, value: arch },
  ...entries.map(([k, type, value, elemType]) => ({ key: `${arch}.${k}`, type, value, elemType })),
])).header;
// A header followed by raw bytes the reader cannot size; kv count bumped to match.
const withRawKv = (tail: Buffer[]) => {
  const good = buildGguf([
    { key: 'general.architecture', type: T.string, value: 'llama' },
    { key: 'llama.block_count', type: T.u32, value: 32 },
  ]);
  const b = Buffer.concat([good, ...tail]);
  b.writeBigUInt64LE(BigInt(3), 16);
  return b;
};

describe('reading a model file — the layer rules for each architecture', () => {
  it('Gemma 4 (bool-array pattern) and Gemma 3 (scalar pattern, or no pattern at all) all end with a per-layer sliding map', () => {
    const g4 = parseGgufHeader(buildGguf(gemma4Kvs()));
    expect(g4.complete).toBe(true);
    // A reader that mistook the array header for a u32 would put a number here.
    expect(g4.header.slidingWindowPattern).toBeNull();
    expect(g4.header.slidingLayers).toEqual(GEMMA4_PATTERN);
    expect(g4.header.slidingLayers!.filter(Boolean)).toHaveLength(28);
    expect([g4.header.keyLength, g4.header.valueLength, g4.header.keyLengthSwa, g4.header.valueLengthSwa]).toEqual([512, 512, 256, 256]);
    expect([g4.header.sharedKvLayers, g4.header.blockCount, g4.header.headCountKv, g4.header.contextLength]).toEqual([20, 35, 1, 131072]);

    const g3 = hdr('gemma3', [
      ['block_count', U, 48], ['attention.head_count_kv', U, 8],
      ['attention.sliding_window', U, 1024], ['attention.sliding_window_pattern', U, 6],
    ]);
    expect(g3.slidingWindowPattern).toBe(6);
    expect(g3.slidingWindowPatternLayers).toBeNull();
    expect(g3.slidingLayers).toEqual(swaPatternMask(48, 6, false));
    expect(g3.slidingLayers!.slice(0, 6)).toEqual([true, true, true, true, true, false]);
    // No pattern key: llama.cpp's own period of 6.
    expect(hdr('gemma3', [['block_count', U, 48], ['attention.sliding_window', U, 1024]]).slidingLayers).toEqual(swaPatternMask(48, 6, false));
    for (const h of [g4.header, g3]) expect(h.contextBytesIsUpperBound).toBe(false);
  });

  it.each([
    [6, 3, false, [true, true, false, true, true, false]],
    [4, 2, true, [false, true, false, true]],
    [4, 0, false, [true, true, true, true]],     // period 0 = every layer slides
    [4, 1, false, [false, false, false, false]], // 1 = none do
  ])('the sliding-layer mask for %i layers, period %i, dense-first=%s', (layers, n, denseFirst, want) => {
    expect(swaPatternMask(layers, n, denseFirst)).toEqual(want);
  });

  it('per-architecture rules copy llama.cpp: dense-first set, default periods, phi3 never slides, exaone4 only at 64 layers', () => {
    // A wrong default mis-sizes the whole family's cache.
    expect([...DENSE_FIRST_ARCHITECTURES].sort()).toEqual(['cohere2moe', 'modern-bert', 'smallthinker']);
    expect(SWA_PATTERN_DEFAULTS).toEqual({
      afmoe: 4, cohere2: 4, cohere2moe: 4, 'exaone-moe': 4, exaone4: 4,
      gemma2: 2, gemma3: 6, gemma3n: 5, 'gemma-embedding': 6, 'gpt-oss': 2,
      llama4: 4, mellum: 4, 'modern-bert': 3, olmo2: 4, plamo3: 8, smallthinker: 4,
    });
    const kvs = (): E[] => [['block_count', U, 8], ['attention.sliding_window', U, 4096], ['attention.sliding_window_pattern', U, 4]];
    expect(hdr('cohere2moe', kvs()).slidingLayers).toEqual([false, true, true, true, false, true, true, true]);
    expect(hdr('cohere2', kvs()).slidingLayers).toEqual([true, true, true, false, true, true, true, false]);
    // phi3 switches sliding off even when its file advertises a window; believing the file would under-count.
    const phi3 = hdr('phi3', [['block_count', U, 32], ['attention.sliding_window', U, 2048], ['attention.sliding_window_pattern', U, 4]]);
    expect(phi3.slidingLayers).toEqual(new Array(32).fill(false));
    const exaone = (n: number) => hdr('exaone4', [['block_count', U, n], ['attention.sliding_window', U, 4096]]);
    expect(exaone(64).slidingLayers).toEqual(swaPatternMask(64, 4, false));
    expect(exaone(30).slidingLayers).toBeNull();
    expect([phi3, exaone(64), exaone(30)].every((h) => !h.contextBytesIsUpperBound)).toBe(true);
  });
});

describe('reading a model file — head counts and recurrent layers', () => {
  it('per-layer head counts are kept whole (scalar = the maximum), a uniform array collapses, absent means multi-head', () => {
    const KV12B = Array.from({ length: 48 }, (_, i) => ((i + 1) % 6 === 0 ? 1 : 8));
    const g12 = hdr('gemma4', [
      ['block_count', U, 48], ['attention.head_count', U, 16], ['attention.head_count_kv', T.array, KV12B, T.i32],
      ['attention.key_length', U, 512], ['attention.value_length', U, 512],
      ['attention.sliding_window', U, 1024], ['attention.shared_kv_layers', U, 0],
      ['attention.sliding_window_pattern', T.array, Array.from({ length: 48 }, (_, i) => (i + 1) % 6 !== 0), T.bool],
    ]);
    expect(g12.headCountKvLayers).toEqual(KV12B);
    expect(g12.headCountKv).toBe(8);
    const uniform = hdr('gemma4', [['block_count', U, 4], ['attention.head_count_kv', T.array, [4, 4, 4, 4], T.i32]]);
    expect([uniform.headCountKv, uniform.headCountKvLayers]).toEqual([4, null]);
    expect(hdr('llama', [['block_count', U, 32], ['attention.head_count', U, 32]]).headCountKv).toBe(32);
    // No explicit widths: embedding_length / head_count.
    const llama = hdr('llama', [['block_count', U, 32], ['embedding_length', U, 4096], ['attention.head_count', U, 32], ['attention.head_count_kv', U, 8]]);
    expect([llama.keyLength, llama.valueLength]).toEqual([128, 128]);
    for (const h of [g12, uniform, llama]) expect(h.contextBytesIsUpperBound).toBe(false);
  });

  it('Qwen 3.5: recurrent layers come from the interval (an MTP block never is), and an explicit array wins', () => {
    const q = hdr('qwen35', [['block_count', U, 24], ['attention.head_count_kv', U, 2], ['full_attention_interval', U, 4]]);
    expect(q.fullAttentionInterval).toBe(4);
    expect(q.slidingLayers).toBeNull();
    expect(q.recurrentLayers!.slice(0, 8)).toEqual([true, true, true, false, true, true, true, false]);
    expect(q.recurrentLayers!.filter((r) => !r)).toHaveLength(6);
    // 41 blocks with 1 MTP block: the derivation runs over 40, block 40 is attention and DOES hold KV.
    const mtp = hdr('qwen35moe', [['block_count', U, 41], ['full_attention_interval', U, 4], ['nextn_predict_layers', U, 1]]);
    expect([mtp.nextnPredictLayers, mtp.recurrentLayers![40], mtp.recurrentLayers]).toEqual([1, false, expect.any(Array)]);
    expect(mtp.recurrentLayers).toHaveLength(41);
    // llama.cpp reads the array first; this one disagrees with the interval on every layer.
    const byArray = [false, false, false, true, false, false, false, true];
    const both = hdr('qwen35', [['block_count', U, 8], ['attention.recurrent_layers', T.array, byArray, T.bool], ['full_attention_interval', U, 4]]);
    expect(both.recurrentLayers).toEqual(byArray);
    // Nothing invented when neither is present.
    expect(hdr('llama', [['block_count', U, 32]]).recurrentLayers).toBeNull();
    for (const h of [q, mtp, both]) expect(h.contextBytesIsUpperBound).toBe(false);
  });
});

describe('reading a model file — what the reader cannot interpret becomes an upper bound, never a guess', () => {
  it.each([
    ['a wanted key in the wrong scalar type', 'llama', [['block_count', T.string, '32'], ['attention.head_count_kv', U, 8]] as E[], 'blockCount'],
    ['sliding pattern array of the wrong element type', 'gemma4',
      [['block_count', U, 4], ['attention.sliding_window', U, 512], ['attention.sliding_window_pattern', T.array, [1, 0, 1, 0], T.f32]] as E[], 'slidingLayers'],
    ['a pattern array that does not cover every layer', 'gemma4',
      [['block_count', U, 35], ['attention.sliding_window_pattern', T.array, [true, false], T.bool]] as E[], 'slidingLayers'],
    ['a sliding window with no known period', 'some-future-arch', [['block_count', U, 32], ['attention.sliding_window', U, 1024]] as E[], 'slidingLayers'],
    ['recurrent_layers of the wrong element type', 'qwen35',
      [['block_count', U, 8], ['attention.recurrent_layers', T.array, [1, 1, 1, 0, 1, 1, 1, 0], T.i32], ['full_attention_interval', U, 4]] as E[], 'recurrentLayers'],
    ['recurrent_layers array too short', 'qwen35',
      [['block_count', U, 24], ['attention.recurrent_layers', T.array, [true, false], T.bool], ['full_attention_interval', U, 4]] as E[], 'recurrentLayers'],
    ['a per-layer head-count array shorter than the model', 'gemma4',
      [['block_count', U, 48], ['attention.head_count_kv', T.array, [8, 1, 8], T.i32]] as E[], 'headCountKvLayers'],
  ])('%s', (_n, arch, entries, nullField) => {
    const h = hdr(arch, entries) as any;
    expect(h[nullField]).toBeNull();
    expect(h.contextBytesIsUpperBound).toBe(true);
  });

  it('the width fallback divides by the SMALLEST head count (the max would under-count)', () => {
    const h = hdr('gemma4', [['block_count', U, 4], ['embedding_length', U, 1024], ['attention.head_count', T.array, [8, 2, 8, 2], T.i32]]);
    expect(h.headCount).toBe(8);
    expect([h.keyLength, h.valueLength]).toEqual([512, 512]);
    expect(h.contextBytesIsUpperBound).toBe(true);
    // A short head-count array still leaves the scalar maximum behind.
    expect(hdr('gemma4', [['block_count', U, 48], ['attention.head_count_kv', T.array, [8, 1, 8], T.i32]]).headCountKv).toBe(8);
  });

  it('an unmeasurable value type, or a crafted deeply nested array, stops there without crashing; earlier keys still count', () => {
    const mystery = parseGgufHeader(withRawKv([str('llama.mystery'), u32(99), u32(1)])).header;
    expect([mystery.blockCount, mystery.contextBytesIsUpperBound]).toEqual([32, true]);
    // 12 bytes per level once blew the call stack.
    const nest: Buffer[] = [];
    for (let i = 0; i < 50_000; i++) nest.push(u32(T.array), u64(1));
    nest.push(u32(T.u32), u64(1), u32(7));
    const nested = parseGgufHeader(withRawKv([str('llama.nested'), u32(T.array), ...nest])).header;
    expect([nested.blockCount, nested.contextBytesIsUpperBound]).toEqual([32, true]);
  });

  it('a header with no architecture keys is NOT flagged: the estimator sees blockCount null and decides', () => {
    const { header } = parseGgufHeader(buildGguf([
      { key: 'general.architecture', type: T.string, value: 'llama' },
      { key: 'general.name', type: T.string, value: 'nothing useful' },
    ]));
    expect([header.blockCount, header.slidingLayers, header.contextBytesIsUpperBound]).toEqual([null, null, false]);
  });
});

describe('reading a model file — bytes that are not a usable header', () => {
  const llamaOnly: Kv[] = [{ key: 'general.architecture', type: T.string, value: 'llama' }];
  it('names what it actually found (magic, version, how few bytes) and accepts the old v2 layout', () => {
    expect(() => parseGgufHeader(buildGguf(llamaOnly, { magic: 'NOPE' }))).toThrow(/NOPE/);
    expect(() => parseGgufHeader(buildGguf(llamaOnly, { version: 1 }))).toThrow(/version 1/);
    expect(() => parseGgufHeader(Buffer.from('GG'))).toThrow(/2 bytes/);
    // v2's table is laid out like v3; refusing it would put an error on every old Llama-2 card.
    const { header } = parseGgufHeader(buildGguf([
      ...llamaOnly, { key: 'llama.block_count', type: U, value: 32 },
      { key: 'llama.embedding_length', type: U, value: 4096 }, { key: 'llama.attention.head_count', type: U, value: 32 },
    ], { version: 2 }));
    expect([header.blockCount, header.headCountKv, header.keyLength, header.contextBytesIsUpperBound]).toEqual([32, 32, 128, false]);
  });
});

describe('reading a model file — one 1 MB read from disk or the web', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gguf-header-test-')); });
  afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

  it('stops after the first chunk when the architecture keys are in, and keeps reading only while they are not', () => {
    const full = buildGguf([...gemma4Kvs(), ...tokenizerTail()]);
    expect(full.length).toBeGreaterThan(2 * CHUNK_BYTES);
    const { header, complete } = parseGgufHeader(full.subarray(0, CHUNK_BYTES));
    expect(complete).toBe(true);
    expect(header.slidingLayers).toEqual(GEMMA4_PATTERN);
    expect(header.contextBytesIsUpperBound).toBe(false);
    expect(header.archBytes).toBeLessThan(4096); // the fact the one-request design rests on
    // 800 bytes is still inside the architecture block: the reader must ask for more.
    const early = parseGgufHeader(full.subarray(0, 800));
    expect([early.complete, early.header.blockCount, early.header.slidingWindowPatternLayers]).toEqual([false, 35, null]);
    // Cut mid-key on an architecture with a default period: the flag comes from the truncation itself.
    const g3 = buildGguf([
      { key: 'general.architecture', type: T.string, value: 'gemma3' },
      { key: 'gemma3.block_count', type: U, value: 48 }, { key: 'gemma3.attention.sliding_window', type: U, value: 1024 },
      { key: 'gemma3.attention.sliding_window_pattern', type: U, value: 6 }, { key: 'gemma3.attention.head_count_kv', type: U, value: 8 },
    ]);
    expect(parseGgufHeader(g3).header.contextBytesIsUpperBound).toBe(false);
    const cut = parseGgufHeader(g3.subarray(0, g3.length - 4));
    expect([cut.complete, cut.header.contextBytesIsUpperBound]).toEqual([false, true]);
  });

  it('a local file is read without loading all of it; a short one parses; a missing one reports the real reason', async () => {
    const big = path.join(dir, 'model.gguf');
    fs.writeFileSync(big, Buffer.concat([buildGguf([...gemma4Kvs(), ...tokenizerTail()]), Buffer.alloc(4 * CHUNK_BYTES)]));
    const h = await readLocalGgufHeader(big);
    expect([h.architecture, h.keyLengthSwa, h.contextBytesIsUpperBound]).toEqual(['gemma4', 256, false]);
    const small = path.join(dir, 'small.gguf');
    fs.writeFileSync(small, buildGguf(gemma4Kvs()));
    expect((await readLocalGgufHeader(small)).blockCount).toBe(35);
    await expect(readLocalGgufHeader(path.join(dir, 'missing.gguf'))).rejects.toThrow(/ENOENT/);
  });

  function fakeServer(body: Buffer) {
    const ranges: string[] = [];
    const fetchImpl = async (_url: string, init: any) => {
      const range = init.headers.Range as string;
      ranges.push(range);
      const [start, end] = range.replace('bytes=', '').split('-').map(Number);
      if (start >= body.length) return { ok: false, status: 416, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0) };
      const slice = body.subarray(start, Math.min(end + 1, body.length));
      return {
        ok: true, status: 206,
        headers: { get: (n: string) => (n === 'content-length' ? String(slice.length) : null) },
        arrayBuffer: async () => slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength),
      };
    };
    return { ranges, fetchImpl };
  }

  it('the web read asks for exactly one 1 MB range, and a small file ends on that one request', async () => {
    const big = fakeServer(buildGguf([...gemma4Kvs(), ...tokenizerTail()]));
    const h = await fetchRemoteGgufHeader('https://example.invalid/model.gguf', big.fetchImpl as any);
    expect(big.ranges).toEqual([`bytes=0-${CHUNK_BYTES - 1}`]);
    expect([h.slidingLayers, h.contextBytesIsUpperBound]).toEqual([GEMMA4_PATTERN, false]);
    const small = fakeServer(buildGguf(gemma4Kvs()));
    expect((await fetchRemoteGgufHeader('https://example.invalid/model.gguf', small.fetchImpl as any)).blockCount).toBe(35);
    expect(small.ranges).toHaveLength(1);
  });

  it('a refusal reports the real status; a server that ignores the range is never buffered whole', async () => {
    const refused = async () => ({ ok: false, status: 403, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0) });
    await expect(fetchRemoteGgufHeader('https://example.invalid/m.gguf', refused as any)).rejects.toThrow(/HTTP 403/);
    // A chunked 200 once read as length 0 and ran the main process out of memory.
    const messages: string[] = [];
    for (const len of ['5048350848', null, 'lots']) {
      let bodyRead = 0;
      const fetchImpl = async () => ({
        ok: true, status: 200,
        headers: { get: (n: string) => (n === 'content-length' ? len : null) },
        arrayBuffer: async () => { bodyRead++; return new ArrayBuffer(8 * 1024 * 1024); },
      });
      await expect(fetchRemoteGgufHeader('https://example.invalid/m.gguf', fetchImpl as any)).rejects.toThrow(/ignored the range request/);
      expect(bodyRead).toBe(0);
      messages.push(await fetchRemoteGgufHeader('https://example.invalid/m.gguf', fetchImpl as any).then(() => '', (e) => String(e.message)));
    }
    // Each shape of "no usable length" is reported as itself.
    expect(new Set(messages).size).toBe(3);
    expect(messages[0]).toContain('5048350848');
  });

  it('the header cache survives a restart, misses on a changed model, keeps one row per repo and shrugs off corruption', () => {
    const header = parseGgufHeader(buildGguf(gemma4Kvs())).header;
    const file = path.join(dir, 'gguf-headers-cache.json');
    const stamp = hfHeaderStamp('a'.repeat(64));
    new GgufHeaderCache(dir).set('unsloth/gemma-4-E2B-it-GGUF', stamp, header);
    expect(new GgufHeaderCache(dir).get('unsloth/gemma-4-E2B-it-GGUF', stamp)?.slidingLayers).toEqual(GEMMA4_PATTERN);

    const cache = new GgufHeaderCache(dir);
    cache.set('repo', hfHeaderStamp('a'.repeat(64)), header);
    expect(cache.get('repo', hfHeaderStamp('b'.repeat(64)))).toBeNull();      // re-uploaded model is re-read
    cache.set('/models/x.gguf', localHeaderStamp(1000), header);
    expect(cache.get('/models/x.gguf', localHeaderStamp(1000))).not.toBeNull();
    expect(cache.get('/models/x.gguf', localHeaderStamp(2000))).toBeNull();   // edited local file is re-read
    cache.set('repo', hfHeaderStamp('b'.repeat(64)), header);
    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(Object.keys(onDisk.entries).filter((k) => k === 'repo')).toEqual(['repo']);
    expect(onDisk.entries.repo.stamp).toBe(hfHeaderStamp('b'.repeat(64)));

    fs.writeFileSync(file, '{not json');
    const broken = new GgufHeaderCache(dir);
    expect(broken.get('repo', 'sha:x')).toBeNull();
    broken.set('repo', 'sha:x', header);
    expect(broken.get('repo', 'sha:x')).not.toBeNull();
  });
});

// ---------------------------------------------------------------------------
// Part 2: adding it up and comparing with the machine
// ---------------------------------------------------------------------------

/** A header with nothing in it, so each case states ONLY the fields it is about. */
function header(over: Partial<GgufHeader> = {}): GgufHeader {
  return {
    architecture: 'test', blockCount: null, contextLength: null,
    headCount: null, headCountLayers: null, headCountKv: null, headCountKvLayers: null,
    embeddingLength: null, keyLength: null, valueLength: null,
    keyLengthSwa: null, valueLengthSwa: null, slidingWindow: null,
    slidingWindowPattern: null, slidingWindowPatternLayers: null,
    fullAttentionInterval: null, nextnPredictLayers: null, expertCount: null,
    recurrentLayers: null, sharedKvLayers: null, slidingLayers: null,
    ssmConvKernel: null, ssmStateSize: null, ssmInnerSize: null, ssmGroupCount: null,
    contextBytesIsUpperBound: false, archBytes: 0,
    ...over,
  };
}
/** The SSM shape every Qwen 3.5/3.6/3.8 file carries; only the inner size varies. */
const ssm = (inner: number) => ({ ssmStateSize: 128, ssmInnerSize: inner, ssmConvKernel: 4, ssmGroupCount: 16 });
const F16 = { k: 'f16', v: 'f16' } as const;
const Q8K = { k: 'q8_0', v: 'f16' } as const;   // what the engine is spawned with today
const BLOCK = 34 / 32;                          // q8_0's 34-byte, 32-value block
const everyFourth = (n: number, nextn = 0) => Array.from({ length: n }, (_, il) => il < n - nextn && (il + 1) % 4 !== 0);

describe('the conversation cache a model needs (kvCacheBytes)', () => {
  const plain = header({ blockCount: 32, headCountKv: 8, keyLength: 128, valueLength: 128 });
  const perLayer = Array.from({ length: 48 }, (_, il) => ((il + 1) % 6 === 0 ? 1 : 8));
  const perToken = (heads: number, k: number, v = k) => heads * (k * 2 + v * 2);
  it.each<[string, GgufHeader, number, typeof F16 | typeof Q8K, number]>([
    ['plain full attention', plain, 4096, F16, 32 * 8 * (128 * 2 + 128 * 2) * 4096 * BLOCK],
    ['an 8-bit KEY cache halves the key half and nothing else', plain, 4096, Q8K, 32 * 8 * (128 + 128 * 2) * 4096 * BLOCK],
    // The scalar is the array's MAXIMUM: reading it would size every layer at 8 heads.
    ['heads come from the per-layer array, never the scalar',
      header({ blockCount: 48, headCountKv: 8, headCountKvLayers: perLayer, keyLength: 256, valueLength: 256 }), 4096, F16,
      perLayer.reduce((s, h) => s + perToken(h, 256) * 4096, 0) * BLOCK],
    // The trailing layers carry a distinct head count, so counting the wrong end gives a different number.
    ['shared_kv_layers drops the TRAILING layers',
      header({ blockCount: 10, headCountKv: 9, headCountKvLayers: [4, 4, 4, 4, 4, 9, 9, 9, 9, 9], keyLength: 128, valueLength: 128, sharedKvLayers: 5 }),
      1024, F16, 5 * perToken(4, 128) * 1024 * BLOCK],
    // MEASURED on the engine: a 1024 window is 4608 cells at the default slots (1024*4 + 512 ubatch), 1536 at one slot.
    ['a sliding layer keeps window x 4 slots + a ubatch',
      header({ blockCount: 10, headCountKv: 1, keyLength: 512, valueLength: 512, keyLengthSwa: 256, valueLengthSwa: 256, slidingWindow: 1024,
        slidingLayers: [true, true, true, true, true, false, false, false, false, false] }),
      32768, F16, (5 * perToken(1, 256) * 4608 + 5 * perToken(1, 512) * 32768) * BLOCK],
    ['a window wider than the context never costs more than the context',
      header({ blockCount: 4, headCountKv: 8, keyLength: 128, valueLength: 128, slidingWindow: 1_000_000, slidingLayers: [true, true, true, true] }),
      4096, F16, 4 * perToken(8, 128) * 4096 * BLOCK],
    ['a context that is not a multiple of 256 rounds UP',
      header({ blockCount: 1, headCountKv: 1, keyLength: 128, valueLength: 128 }), 4000, F16, perToken(1, 128) * 4096 * BLOCK],
  ])('%s', (_n, h, ctx, cache, expected) => {
    const kv = kvCacheBytes(h, ctx, cache);
    expect(kv.bytes).toBe(expected);
    expect(kv.isUpperBound).toBe(false);
  });

  it('sequence slots are real cells: a 512 window is 2560 cells, and one slot would under-count three-fold', () => {
    const h = header({ blockCount: 4, headCountKv: 8, keyLength: 256, valueLength: 256, slidingWindow: 512, slidingLayers: [true, true, true, true] });
    const layerToken = 8 * (256 * 2 + 256 * 2);
    expect(kvCacheBytes(h, 32768, F16).bytes).toBe(4 * layerToken * 2560 * BLOCK);
  });

  it('recurrent layers hold no attention cache but DO hold a measured state: three real models, to the byte', () => {
    // nRec x n_seq_max x [d_state*d_inner + (d_conv-1)*(d_inner + 2*n_group*d_state)] x 4, checked against what llama.cpp prints.
    const hybrid = (blocks: number, inner: number, heads: number, nextn = 0) =>
      header({ blockCount: blocks, headCountKv: heads, keyLength: 256, valueLength: 256, ...ssm(inner), recurrentLayers: everyFourth(blocks, nextn) });
    const stateOf = (h: GgufHeader, attnLayers: number, heads: number) =>
      kvCacheBytes(h, 4096, Q8K).bytes - attnLayers * heads * (256 + 256 * 2) * 4096 * BLOCK;
    expect(stateOf(hybrid(24, 2048, 2), 6, 2)).toBe(80_805_888);          // Qwen3.5-2B: 77.06 MiB
    expect(stateOf(hybrid(32, 4096, 4), 8, 4)).toBe(201.00 * MIB);        // Qwen3.5-9B
    expect(stateOf(hybrid(65, 6144, 4, 1), 17, 4)).toBe(598.50 * MIB);    // Qwen3.8-27B with one MTP layer
  });

  it.each<[string, GgufHeader | null, number, number]>([
    // Adding 0 here would under-count a 27B by 598 MiB and call it exact.
    ['a hybrid model whose SSM shape is missing', header({ blockCount: 32, headCountKv: 4, keyLength: 256, valueLength: 256, recurrentLayers: everyFourth(32) }), 32768, Math.max(2 * GB, 9 * GB * 0.25)],
    ['an unread header', null, 32768, 2 * GB],
    ['a layer whose head count is unknown (a partial sum would UNDER-count)', header({ blockCount: 4, headCountKv: null, keyLength: 128, valueLength: 128 }), 32768, Math.max(2 * GB, 9 * GB * 0.25)],
  ])('%s falls back to a ceiling and says so', (_n, h, ctx, bytes) => {
    const kv = kvCacheBytes(h, ctx, Q8K, 9 * GB);
    expect(kv.isUpperBound).toBe(true);
    if (h) expect(kv.bytes).toBe(bytes);
    else expect(kvCacheBytes(h, ctx, F16).bytes).toBe(bytes);
  });

  it('nonsense stays an upper bound; the unknown-model ceiling scales with the context and the model', () => {
    // shared_kv_layers >= layer count: a silent zero would be an under-count of the whole cache presented as exact.
    const nonsense = kvCacheBytes(header({ blockCount: 35, headCountKv: 1, keyLength: 512, valueLength: 512, sharedKvLayers: 35 }), 131072, Q8K);
    expect(nonsense.bytes).toBe(35 * (512 + 512 * 2) * 131072 * BLOCK);
    expect(nonsense.isUpperBound).toBe(true);
    expect(kvCacheBytes(header({ blockCount: 8, headCountKv: 4, keyLength: 128, valueLength: 128, contextBytesIsUpperBound: true }), 4096, F16).isUpperBound).toBe(true);
    expect(kvCacheBytes(null, 131072, F16).bytes).toBe(8 * GB);
    // A dense 70B really needs 8.05 GB at 32k with 8-bit keys; the old flat 2 GB was a false statement.
    expect(kvCacheBytes(null, 32768, Q8K, 40 * GB).bytes).toBeGreaterThan(80 * 8 * (128 + 128 * 2) * 32768);
  });
});

function inputs(over: Partial<MemoryCheckInputs> = {}): MemoryCheckInputs {
  return {
    modelBytes: 4 * GB, kvBytes: 0, contextLength: 32768,
    poolBytes: 8 * GB, poolIsGpu: true, availableBytes: 32 * GB, loadedBytes: 0,
    ...over,
  };
}

describe('the verdict for one model on one machine (estimateFit)', () => {
  // Default machine: an 8 GB graphics pool and 32 GB of system memory free.
  const shared = { poolIsShared: true, totalMemBytes: 121.5 * GB };
  it.each<[string, Partial<MemoryCheckInputs>, string]>([
    ['6 GB model + 0.5 GB cache is inside 90% of the pool', { modelBytes: 6 * GB, kvBytes: 0.5 * GB }, 'fits'],
    ['need includes a 1 GB vision file and 512 MB headroom (7.5 GB > 90%)', { modelBytes: 6 * GB, visionBytes: GB }, 'tight'],
    ['over 90% of the pool but inside it', { modelBytes: 7 * GB }, 'tight'],
    ['over the pool but inside pool + free memory: a split that really runs', { modelBytes: 12 * GB, kvBytes: GB }, 'tight'],
    ['past the pool AND the memory free now', { modelBytes: 60 * GB }, 'too-large'],
    ['resident models come off the pool', { modelBytes: 6 * GB, loadedBytes: 4 * GB }, 'tight'],
    ['an over-committed pool is zero, not negative', { modelBytes: 6 * GB, loadedBytes: 999 * GB }, 'tight'],
    ['...and with no free memory either, too large', { modelBytes: 6 * GB, loadedBytes: 999 * GB, availableBytes: 0 }, 'too-large'],
    // The cache may raise a verdict to tight but never block: lowering the context is the advice.
    ['a huge cache on a model that fits alone is only a warning', { modelBytes: 30 * GB, kvBytes: 100 * GB }, 'tight'],
    ['...but a model that does not fit alone is still blocked', { modelBytes: 100 * GB, kvBytes: 100 * GB }, 'too-large'],
    // Laptop: an 84 GiB "device" that IS the 121.5 GiB of RAM; adding them would offer 158 GiB.
    ['shared memory is not counted twice', { modelBytes: 150 * GB, poolBytes: 84 * GB, poolIsDedicatedVram: false, totalMemBytes: 121.5 * GB, availableBytes: 74 * GB }, 'too-large'],
    ['a discrete card really is extra memory', { modelBytes: 150 * GB, poolBytes: 84 * GB, poolIsDedicatedVram: true, totalMemBytes: 121.5 * GB, availableBytes: 74 * GB }, 'tight'],
    // Reported bug: a 2B model read "Will be tight" on a 128 GB laptop scored against its 4 GB BIOS carve-out.
    ['a 2B model against the 4 GB carve-out', { modelBytes: 1.9 * GB, kvBytes: 1.75 * GB, contextLength: 131072, poolBytes: 4.29 * GB, poolIsDedicatedVram: true, availableBytes: 106 * GB }, 'tight'],
    ['the same model against the real shared pool', { modelBytes: 1.9 * GB, kvBytes: 1.75 * GB, contextLength: 131072, poolBytes: 86016 * MIB, ...shared, poolIsDedicatedVram: false, availableBytes: 106 * GB }, 'fits'],
    ['room on the chip is the SMALLER of allowance and free RAM, never the sum', { modelBytes: 30 * GB, poolBytes: 84 * GB, ...shared, availableBytes: 20 * GB }, 'tight'],
    ['a resident model is subtracted once, not from both', { modelBytes: 41.5 * GB, poolBytes: 84 * GB, ...shared, availableBytes: 80 * GB, loadedBytes: 40 * GB }, 'tight'],
    ['beyond the allowance it splits, up to the RAM...', { modelBytes: 100 * GB, poolBytes: 84 * GB, ...shared, availableBytes: 106 * GB }, 'tight'],
    ['...and no further', { modelBytes: 125 * GB, poolBytes: 84 * GB, ...shared, availableBytes: 106 * GB }, 'too-large'],
    ['a dedicated flag always wins over a stray shared flag', { modelBytes: 30 * GB, poolBytes: 84 * GB, ...shared, poolIsDedicatedVram: true, availableBytes: 20 * GB }, 'fits'],
  ])('%s', (_n, over, fit) => {
    expect(estimateFit(inputs(over)).fit).toBe(fit);
  });

  it('a model the machine can hold, but not while other apps are using it, is not called too large', () => {
    // 8 GB card, 64 GB of memory in all, only 4 GB free this minute.
    const busy = estimateFit(inputs({ modelBytes: 20 * GB, poolIsDedicatedVram: true, totalMemBytes: 64 * GB, availableBytes: 4 * GB }));
    expect(busy.fit).toBe('tight');
    expect(busy.label).toMatch(/close other apps/);
    expect(busy.breakdown!.memory!.why).toMatch(/frees more/);
    // The same machine with no graphics chip.
    const ramOnly = estimateFit(inputs({
      modelBytes: 20 * GB, poolBytes: 32 * GB, poolIsGpu: false, totalMemBytes: 32 * GB, availableBytes: 4 * GB, loadedBytes: 20 * GB,
    }));
    expect(ramOnly.label).toMatch(/close other apps/);
    // More than the card and all the memory together is still too large.
    expect(estimateFit(inputs({ modelBytes: 80 * GB, poolIsDedicatedVram: true, totalMemBytes: 64 * GB, availableBytes: 60 * GB })).fit).toBe('too-large');
  });

  it('the pre-session check says nothing when the model fits on a separate graphics chip, however little system memory is free', () => {
    const v = checkMemoryForLoad(inputs({
      modelBytes: 9 * GB, kvBytes: 4 * GB, availableBytes: 5 * GB, poolBytes: 24 * GB, poolIsGpu: true, poolIsDedicatedVram: true,
    }));
    expect(v.verdict).toBe('ok');
  });

  it('each reason for "tight", the "fits" case and "too-large" read differently; a CPU-only pool never claims a GPU', () => {
    const labels = [
      inputs({ modelBytes: 7 * GB }), inputs({ modelBytes: 12 * GB, kvBytes: GB }),
      inputs({ modelBytes: 30 * GB, kvBytes: 100 * GB, poolBytes: 40 * GB }),
      inputs({ modelBytes: 6 * GB, kvBytes: 0.5 * GB }), inputs({ modelBytes: 60 * GB }),
    ].map((i) => estimateFit(i).label);
    expect(new Set(labels).size).toBe(5);
    const cpu = estimateFit(inputs({ modelBytes: 6 * GB, kvBytes: 0.5 * GB, poolIsGpu: false }));
    expect(cpu.fit).toBe('fits');
    expect(cpu.label).not.toMatch(/gpu/i);
    expect(labels[3]).toMatch(/gpu/i);
    expect(labels[1]).toMatch(/too big for your/); // a split says it is too big for the card alone
  });

  it('the size bubble reads a breakdown: parts, no 0.0 GB vision row, "up to" flag, advice only when not fitting', () => {
    expect(WORKING_HEADROOM_BYTES).toBe(512 * MIB);
    const r = estimateFit(inputs({ modelBytes: 6 * GB, visionBytes: GB, kvBytes: 0.25 * GB }));
    expect(r.breakdown).toMatchObject({ modelBytes: 6 * GB, visionBytes: GB, contextBytes: 0.25 * GB, contextLength: 32768 });
    expect(estimateFit(inputs()).breakdown?.visionBytes).toBeUndefined();
    expect(estimateFit(inputs({ kvIsUpperBound: true })).breakdown?.contextBytesIsUpperBound).toBe(true);
    expect(estimateFit(inputs()).breakdown?.contextBytesIsUpperBound).toBeUndefined();
    const advice = (o: Partial<MemoryCheckInputs>) => estimateFit(inputs(o)).breakdown?.advice;
    expect(advice({ modelBytes: 6 * GB, kvBytes: 0.5 * GB })).toBeUndefined();
    expect(advice({ modelBytes: 7 * GB })).toMatch(/lower Context length/);
    expect(advice({ modelBytes: 60 * GB })).toBe(advice({ modelBytes: 7 * GB }));
  });

  describe('the one-sentence reason beside the verdict', () => {
    // Shared-memory laptop (Strix Halo class): an 84 GB chip share inside 121.5 GB of memory.
    const sharedBox = { poolBytes: 84 * GB, poolIsShared: true, totalMemBytes: 121.5 * GB, availableBytes: 106 * GB };
    const why = (o: Partial<MemoryCheckInputs>) => estimateFit(inputs({ ...sharedBox, ...o })).breakdown!.memory!.why;

    it('carries the numbers it compared, and names free memory when that is the limit', () => {
      const r = estimateFit(inputs({ ...sharedBox, modelBytes: 30 * GB, kvBytes: 2 * GB, availableBytes: 20 * GB }));
      const m = r.breakdown!.memory!;
      expect(m).toMatchObject({ gpuBytes: 84 * GB, gpuIsShared: true, freeNowBytes: 20 * GB, roomBytes: 20 * GB, totalBytes: 121.5 * GB });
      expect(m.needBytes).toBeGreaterThan(32 * GB);
      expect(m.why).toMatch(/free right now/);
    });

    it('a fit, a split and a too-large each get their own reason', () => {
      const fits = why({ modelBytes: 2 * GB });
      const split = why({ modelBytes: 100 * GB });
      const big = why({ modelBytes: 125 * GB });
      expect(split).toMatch(/main processor/);
      expect(new Set([fits, split, big]).size).toBe(3);
      expect(estimateFit(inputs({ ...sharedBox, modelBytes: 125 * GB })).fit).toBe('too-large');
    });

    it('hedges with "up to" exactly when the context share is a ceiling', () => {
      expect(why({ modelBytes: 2 * GB, kvIsUpperBound: true })).toMatch(/up to /);
      expect(why({ modelBytes: 2 * GB })).not.toMatch(/up to /);
    });

    it('a machine with no graphics chip never calls total memory "free" or names a chip', () => {
      const ramOnly = (o: Partial<MemoryCheckInputs>) => estimateFit(inputs({
        poolBytes: 32 * GB, poolIsGpu: false, totalMemBytes: 32 * GB, availableBytes: 6 * GB, ...o,
      })).breakdown!.memory!.why;
      expect(ramOnly({ modelBytes: 4 * GB, kvBytes: GB })).not.toMatch(/free/);
      // A model already loaded leaves less than the whole pool: the estimator treats that as a split, but
      // there is no graphics chip to blame.
      expect(ramOnly({ modelBytes: 20 * GB, kvBytes: GB, loadedBytes: 14 * GB })).not.toMatch(/graphics chip/);
    });
  });
});

describe('the pool a model is scored against, and the memory free right now', () => {
  it('uses the first REAL GPU: the install\'s own flag wins, CPU/software devices are skipped, unmeasured is no pool', () => {
    const t = { totalMemBytes: 128 * GB };
    expect(poolFromDevices(
      [{ backend: 'Vulkan0', name: 'AMD Radeon 8060S Graphics (RADV STRIX_HALO)', totalMiB: 86016, freeMiB: 83660, isGpu: true }], t,
    )).toEqual({ poolBytes: 86016 * MIB, poolIsGpu: true });
    expect(poolFromDevices([
      { backend: 'Vulkan0', name: 'Mesa Software Device', totalMiB: 124406, isGpu: false },
      { backend: 'Vulkan1', name: 'NVIDIA GeForce RTX 4090', totalMiB: 24564, isGpu: true },
    ], t).poolBytes).toBe(24564 * MIB);
    expect(poolFromDevices([
      { backend: 'CPU0', name: 'AMD Ryzen', totalMiB: 130000 },
      { backend: 'Vulkan0', name: 'llvmpipe (LLVM 19)', totalMiB: 130000 },
      { backend: 'Vulkan1', name: 'NVIDIA GeForce RTX 4090', totalMiB: 24564 },
    ], t).poolBytes).toBe(24564 * MIB);
    // A null read as 0 would make every model too-large and refuse to create a session at all.
    const unmeasured = [{ backend: 'Vulkan0', name: 'Some GPU', totalMiB: null, freeMiB: null, isGpu: true }];
    expect(poolFromDevices(unmeasured, { totalMemBytes: 32 * GB })).toEqual({ poolBytes: 32 * GB, poolIsGpu: false });
    expect(poolFromDevices([...unmeasured, { backend: 'Vulkan1', name: 'Real GPU', totalMiB: 8192, isGpu: true }], { totalMemBytes: 32 * GB }).poolBytes).toBe(8192 * MIB);
  });

  it('with no usable device list it falls back to detected VRAM, then total RAM, and stops claiming a GPU', () => {
    const t = { totalMemBytes: 32 * GB };
    expect(poolFromDevices(null, { ...t, detectedVramBytes: 8 * GB })).toEqual({ poolBytes: 8 * GB, poolIsGpu: true });
    expect(poolFromDevices(undefined, { ...t, detectedVramBytes: null })).toEqual({ poolBytes: 32 * GB, poolIsGpu: false });
    expect(poolFromDevices({ nonsense: true }, t).poolIsGpu).toBe(false);
    expect(poolFromDevices([{ backend: 'Vulkan0', name: 'GPU', totalMiB: 0, isGpu: true }], t).poolIsGpu).toBe(false);
  });

  it('free memory is read the way each platform reports it, and a failing reader falls back to the cautious number', () => {
    const meminfo = 'MemTotal:       131299568 kB\nMemFree:         6690268 kB\nMemAvailable:    81691368 kB\n';
    expect(availableMemoryBytes({ platform: 'linux', readFileSync: () => meminfo, freemem: () => 1 })).toBe(81691368 * 1024);
    const vmStat = ['Mach Virtual Memory Statistics: (page size of 16384 bytes)', 'Pages free: 100.', 'Pages active: 9999.', 'Pages inactive: 50.', 'Pages purgeable: 5.'].join('\n');
    expect(availableMemoryBytes({ platform: 'darwin', runCommand: () => vmStat, freemem: () => 1 })).toBe((100 + 50 + 5) * 16384);
    expect(availableMemoryBytes({ platform: 'win32', freemem: () => 3 * GB })).toBe(3 * GB);
    expect(availableMemoryBytes({ platform: 'linux', readFileSync: () => { throw new Error('no /proc'); }, freemem: () => 2 * GB })).toBe(2 * GB);
    expect(availableMemoryBytes({ platform: 'darwin', runCommand: () => 'nothing useful', freemem: () => 2 * GB })).toBe(2 * GB);
  });

  it('the default macOS reader gives vm_stat a timeout and falls back when it hangs, so memory checks cannot freeze the app', () => {
    mockExecFileSync.mockReset();
    mockExecFileSync.mockReturnValue('Mach Virtual Memory Statistics: (page size of 4096 bytes)\nPages free: 10.\n');
    expect(availableMemoryBytes({ platform: 'darwin', freemem: () => 1 })).toBe(10 * 4096);
    expect(mockExecFileSync).toHaveBeenCalledWith('vm_stat', [], expect.objectContaining({ timeout: VM_STAT_TIMEOUT_MS }));
    expect(VM_STAT_TIMEOUT_MS).toBeGreaterThan(0);
    expect(VM_STAT_TIMEOUT_MS).toBeLessThanOrEqual(5_000);
    mockExecFileSync.mockImplementation(() => { throw Object.assign(new Error('spawnSync vm_stat ETIMEDOUT'), { code: 'ETIMEDOUT' }); });
    expect(availableMemoryBytes({ platform: 'darwin', freemem: () => 2 * GB })).toBe(2 * GB);
  });

  it('loaded and loading models are resident (mid-load memory is already taken); sleeping and unloaded are not', () => {
    expect(['loaded', 'loading', 'sleeping', 'unloaded'].map((s) => isResident(s as any))).toEqual([true, true, false, false]);
  });

  it('a model\'s own context setting wins, else the engine default, and a missing or malformed section is survived', () => {
    const models = { 'gemma-4-E2B-it-Q8_0': { contextLength: 131072 }, 'Qwen3.5-9B-Q8_0': { contextLength: null } };
    expect(contextLengthFor('gemma-4-E2B-it-Q8_0', models, 32768)).toBe(131072);
    expect(contextLengthFor('Qwen3.5-9B-Q8_0', models, 32768)).toBe(32768);
    expect(contextLengthFor('never-configured', models, 32768)).toBe(32768);
    for (const bad of [null, undefined, { x: 'nonsense' }, { x: { contextLength: -5 } }]) expect(contextLengthFor('x', bad as any, 32768)).toBe(32768);
  });
});

describe('the warning before a session starts (checkMemoryForLoad) and the disk check before a download', () => {
  const roomy = { poolBytes: 80 * GB };
  it('ok when it fits what is free; the warning opens with the numbers that matter and marks an estimated cache "up to"', () => {
    const ok = checkMemoryForLoad(inputs({ modelBytes: 4 * GB, kvBytes: 0.5 * GB, ...roomy }));
    expect([ok.verdict, ok.headline]).toEqual(['ok', '']);
    const tight = { modelBytes: 9 * GB, kvBytes: 4 * GB, availableBytes: 6 * GB, ...roomy };
    const full = checkMemoryForLoad(inputs({ ...tight, visionBytes: GB, loadedBytes: 5 * GB }));
    expect(full.verdict).toBe('tight');
    for (const n of ['9.7', '1.1', '4.3', '5.4', '32k']) expect(full.headline).toContain(n);
    const est = checkMemoryForLoad(inputs({ ...tight, kvIsUpperBound: true }));
    const exact = checkMemoryForLoad(inputs(tight));
    expect(est.headline).not.toBe(exact.headline);
    expect(est.headline).toContain('4.3');
    // A text-only model gets no vision part: one fewer " + " joint than a model with a vision file.
    const joints = (h: string) => (h.match(/ \+ /g) ?? []).length;
    expect([joints(exact.headline), joints(full.headline)]).toEqual([1, 2]);
  });

  it('BLOCKS past pool + free memory with a next step; warns on "more than free now" without subtracting loaded twice', () => {
    const blocked = checkMemoryForLoad(inputs({ modelBytes: 200 * GB, ...roomy }));
    expect(blocked.verdict).toBe('too-large');
    expect(blocked.detail).toContain('lower Context length');
    const warn = checkMemoryForLoad(inputs({ modelBytes: 9 * GB, kvBytes: 0.5 * GB, loadedBytes: 20 * GB, availableBytes: 8 * GB, ...roomy }));
    expect(warn.verdict).toBe('tight');
    expect(warn.detail).toContain('8.6');   // needs 9 + 0.5 + headroom; loaded already excluded from "available"
  });

  it('a dismissal silences the warning only at the SAME context length, and never a block', () => {
    const tight = inputs({ modelBytes: 9 * GB, kvBytes: 0.5 * GB, availableBytes: 8 * GB, ...roomy });
    expect(checkMemoryForLoad({ ...tight, dismissed: { contextLength: 32768 } }).verdict).toBe('ok');
    expect(checkMemoryForLoad({ ...tight, dismissed: { contextLength: 8192 } }).verdict).toBe('tight');
    expect(checkMemoryForLoad({ ...tight, dismissed: null }).verdict).toBe('tight');
    expect(checkMemoryForLoad(inputs({ modelBytes: 200 * GB, ...roomy, dismissed: { contextLength: 32768 } })).verdict).toBe('too-large');
  });

  it('the disk needs size + 5%; a resume is judged on the bytes REMAINING', () => {
    expect(checkDiskSpace(10 * GB, 20 * GB)).toBeNull();
    expect(checkDiskSpace(10 * GB, 10.4 * GB)).not.toBeNull();
    // 80 of 100 GB already on disk with 30 free: refusing would push the user to delete the partial that makes it fit.
    expect(checkDiskSpace(100 * GB, 30 * GB)).not.toBeNull();
    expect(checkDiskSpace(100 * GB, 30 * GB, 80 * GB)).toBeNull();
    expect(checkDiskSpace(100 * GB, 5 * GB, 80 * GB)).toContain('21.5');
  });
});

describe('the real models on this machine keep their verdicts (headers read off real files)', () => {
  const z13 = { poolBytes: 86016 * MIB, poolIsGpu: true, availableBytes: 70 * GB, loadedBytes: 0 };
  const fitOf = (h: GgufHeader, size: number) => {
    const kv = kvCacheBytes(h, 32768, Q8K, size * GB);
    return { kv: kv.bytes / GB, fit: estimateFit({ modelBytes: size * GB, kvBytes: kv.bytes, contextLength: 32768, ...z13 }).fit };
  };
  it('Qwen3.5-9B, gemma-4-E2B, gemma-4-12b all fit; the 103.7 GB Qwen3.8-Flash splits and is NOT blocked', () => {
    const q9 = fitOf(header({ blockCount: 32, headCountKv: 4, keyLength: 256, valueLength: 256, ...ssm(4096), recurrentLayers: everyFourth(32) }), 8.87);
    expect(q9.kv).toBeCloseTo(0.99, 2);                       // 0.80 GB cache + 0.20 GB state
    const e2b = fitOf(header({
      blockCount: 35, headCountKv: 1, keyLength: 512, valueLength: 512, keyLengthSwa: 256, valueLengthSwa: 256, slidingWindow: 512,
      slidingLayers: Array.from({ length: 35 }, (_, il) => (il + 1) % 5 !== 0), sharedKvLayers: 20,
    }), 4.7);
    expect(e2b.kv).toBeCloseTo(0.17, 2);
    const g12 = fitOf(header({
      blockCount: 48, headCountKv: 8, headCountKvLayers: Array.from({ length: 48 }, (_, il) => ((il + 1) % 6 === 0 ? 1 : 8)),
      keyLength: 512, valueLength: 512, keyLengthSwa: 256, valueLengthSwa: 256, slidingWindow: 1024,
      slidingLayers: Array.from({ length: 48 }, (_, il) => (il + 1) % 6 !== 0),
    }), 6.86);
    // llama.cpp really allocates 1.459 GB; one sequence slot gave 0.772 GB and said "fits on your GPU" for a model that spills.
    expect(g12.kv).toBeCloseTo(1.52, 2);
    expect(g12.kv).toBeGreaterThan(1.459);
    expect(g12.kv).toBeLessThan(1.459 * 1.1);
    const flash = fitOf(header({ blockCount: 48, headCountKv: 2, keyLength: 256, valueLength: 256, ...ssm(6144), recurrentLayers: everyFourth(48) }), 103.69);
    expect([q9.fit, e2b.fit, g12.fit, flash.fit]).toEqual(['fits', 'fits', 'fits', 'tight']);
  });
});
