// A bzip2 reader written in this program, so a voice published only as a .tar.bz2 can be installed on every computer.
//
// WHY it exists (card 267, read-aloud tiers): the built-in voice (Kokoro) is published as one .tar.bz2 and nowhere else in a form the speech engine
// takes. voice-assets.ts deliberately ships no bzip2 program (Linux `tar` shells out to one most computers lack), so the app un-bzip2s in-process,
// exactly as it already un-gzips and un-tars the speech runtime. Decoding is the format described in the bzip2 sources (Huffman, move-to-front,
// run lengths, an inverse Burrows-Wheeler transform, then the first run-length pass).
//
// WHY it is a generator that yields to the event loop between blocks: this runs in the app's main process (performance rule 1: main never blocks).
// One block is up to 900 kB of output, a few tens of milliseconds; `await setImmediate` between blocks keeps every window responsive while 150 MB unpack.
// WHY the checks: every block's CRC and the whole stream's CRC are verified, so a decoder bug or a damaged file fails loudly instead of installing
// a voice that cannot speak (the archive is also pinned by sha256 before it gets here).
import { promises as fsp } from 'fs';

const BLOCK_MAGIC_HI = 0x314159, BLOCK_MAGIC_LO = 0x265359;
const END_MAGIC_HI = 0x177245, END_MAGIC_LO = 0x385090;
/** A compressed block cannot be longer than this (900 kB of input that does not compress, plus its tables). */
const MAX_BLOCK_BYTES = 1_200_000;
const READ_CHUNK = 4 * 1024 * 1024;

// The CRC bzip2 uses is the MSB-first CRC-32 (polynomial 0x04C11DB7), not the zip one.
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i << 24;
    for (let k = 0; k < 8; k++) c = c & 0x80000000 ? (c << 1) ^ 0x04c11db7 : c << 1;
    t[i] = c >>> 0;
  }
  return t;
})();

class Bits {
  private buf: Buffer = Buffer.alloc(0);
  private pos = 0;      // next byte
  private bitBuf = 0;   // up to 32 pending bits
  private bitCount = 0;
  private eof = false;
  constructor(private readonly fh: fsp.FileHandle) {}

  /** Make sure the next `n` bytes are in memory (or the file has ended). Only called between blocks, so reads stay in big slices. */
  async ensure(n: number): Promise<void> {
    while (!this.eof && this.buf.length - this.pos < n) {
      const chunk = Buffer.allocUnsafe(READ_CHUNK);
      const { bytesRead } = await this.fh.read(chunk, 0, READ_CHUNK, null);
      if (bytesRead === 0) { this.eof = true; break; }
      this.buf = Buffer.concat([this.buf.subarray(this.pos), chunk.subarray(0, bytesRead)]);
      this.pos = 0;
    }
  }
  /** True when no bytes (and no whole pending byte) remain. */
  atEnd(): boolean { return this.eof && this.pos >= this.buf.length && this.bitCount < 8; }
  /** Throw away the bits left in the current byte (a stream ends on a byte). */
  alignToByte(): void { this.bitBuf = 0; this.bitCount = 0; }

  bits(n: number): number {
    while (this.bitCount < n) {
      if (this.pos >= this.buf.length) throw new Error('The voice file ended in the middle of a block (the download is damaged).');
      this.bitBuf = ((this.bitBuf << 8) | this.buf[this.pos++]) >>> 0;
      this.bitCount += 8;
      if (this.bitCount > 24) {
        // 32-bit buffer: only reached when n <= 24 leaves room; keep the value in range by taking what is asked now.
        break;
      }
    }
    if (this.bitCount < n) {
      // a 25..32 bit ask: take two parts
      const hi = this.bits(n - 16);
      return (hi * 65536) + this.bits(16);
    }
    const v = (this.bitBuf >>> (this.bitCount - n)) & (n === 32 ? 0xffffffff : (1 << n) - 1);
    this.bitCount -= n;
    this.bitBuf = this.bitCount === 0 ? 0 : this.bitBuf & ((1 << this.bitCount) - 1);
    return v >>> 0;
  }
  bit(): number { return this.bits(1); }
}

interface HuffTable { limit: Int32Array; base: Int32Array; perm: Int32Array; minLen: number; maxLen: number }

function makeTable(lengths: Uint8Array, alphaSize: number): HuffTable {
  let minLen = 32, maxLen = 0;
  for (let i = 0; i < alphaSize; i++) { if (lengths[i] > maxLen) maxLen = lengths[i]; if (lengths[i] < minLen) minLen = lengths[i]; }
  const perm = new Int32Array(alphaSize);
  let pp = 0;
  for (let l = minLen; l <= maxLen; l++) for (let s = 0; s < alphaSize; s++) if (lengths[s] === l) perm[pp++] = s;
  const base = new Int32Array(23), limit = new Int32Array(23);
  const count = new Int32Array(23);
  for (let i = 0; i < alphaSize; i++) count[lengths[i] + 1]++;
  for (let i = 1; i < 23; i++) count[i] += count[i - 1];
  let vec = 0;
  for (let i = minLen; i <= maxLen; i++) {
    vec += count[i + 1] - count[i];
    limit[i] = vec - 1;
    vec <<= 1;
  }
  for (let i = minLen + 1; i <= maxLen; i++) base[i] = ((limit[i - 1] + 1) << 1) - count[i];
  base[minLen] = 0 - count[minLen];
  // WHY base uses count[i]: the same arrangement as the reference decoder, so `perm[code - base[len]]` is the symbol.
  return { limit, base, perm, minLen, maxLen };
}

/** One block's text after the inverse transform and the first run-length pass. */
/** One decoded block and its CRC (already checked against the file's own, so the caller never recomputes it). */
interface Block { data: Buffer; crc: number }
function decodeBlock(bits: Bits, level: number): Block {
  const blockCrc = bits.bits(32);
  if (bits.bit()) throw new Error('This voice file uses a bzip2 option (randomised blocks) the app does not read.');
  const origPtr = bits.bits(24);
  // Which byte values occur at all: a 16-bit map of 16-value groups, then a 16-bit map inside each used group.
  const inUse16 = bits.bits(16);
  const seqToUnseq: number[] = [];
  for (let i = 0; i < 16; i++) {
    if (inUse16 & (0x8000 >> i)) {
      const m = bits.bits(16);
      for (let j = 0; j < 16; j++) if (m & (0x8000 >> j)) seqToUnseq.push(i * 16 + j);
    }
  }
  if (seqToUnseq.length === 0) throw new Error('A block of the voice file has no data (the download is damaged).');
  const alphaSize = seqToUnseq.length + 2;
  const nGroups = bits.bits(3);
  if (nGroups < 2 || nGroups > 6) throw new Error('A block of the voice file is malformed (the download is damaged).');
  const nSelectors = bits.bits(15);
  if (nSelectors < 1) throw new Error('A block of the voice file is malformed (the download is damaged).');
  const selMtf = Array.from({ length: nGroups }, (_, i) => i);
  const selectors = new Uint8Array(nSelectors);
  for (let i = 0; i < nSelectors; i++) {
    let j = 0;
    while (bits.bit()) { j++; if (j >= nGroups) throw new Error('A block of the voice file is malformed (the download is damaged).'); }
    const v = selMtf[j];
    for (; j > 0; j--) selMtf[j] = selMtf[j - 1];
    selMtf[0] = v;
    selectors[i] = v;
  }
  const tables: HuffTable[] = [];
  for (let t = 0; t < nGroups; t++) {
    const lens = new Uint8Array(alphaSize);
    let cur = bits.bits(5);
    for (let s = 0; s < alphaSize; s++) {
      for (;;) {
        if (cur < 1 || cur > 20) throw new Error('A block of the voice file is malformed (the download is damaged).');
        if (!bits.bit()) break;
        cur += bits.bit() ? -1 : 1;
      }
      lens[s] = cur;
    }
    tables.push(makeTable(lens, alphaSize));
  }

  // Symbols: Huffman, in groups of 50 each with its own table; move-to-front; runs of the same byte as RUNA/RUNB digits.
  const blockMax = level * 100000;
  const tt = new Uint32Array(blockMax);
  const unz = new Int32Array(256);
  const mtf = new Uint8Array(256);
  for (let i = 0; i < 256; i++) mtf[i] = i;
  const eob = seqToUnseq.length + 1;
  let n = 0, groupNo = -1, groupPos = 0, table = tables[0];
  let runLen = 0, runWeight = 1;
  const next = (): number => {
    if (groupPos === 0) {
      groupNo++;
      if (groupNo >= nSelectors) throw new Error('A block of the voice file is malformed (the download is damaged).');
      groupPos = 50; table = tables[selectors[groupNo]];
    }
    groupPos--;
    let len = table.minLen;
    let code = bits.bits(len);
    while (code > table.limit[len]) {
      len++;
      if (len > table.maxLen) throw new Error('A block of the voice file is malformed (the download is damaged).');
      code = (code << 1) | bits.bit();
    }
    const idx = code - table.base[len];
    if (idx < 0 || idx >= alphaSize) throw new Error('A block of the voice file is malformed (the download is damaged).');
    return table.perm[idx];
  };
  for (;;) {
    const sym = next();
    if (sym <= 1) { // RUNA (0) or RUNB (1): a digit of the length of a run of the front byte
      runLen += runWeight << sym;
      runWeight <<= 1;
      if (runLen > blockMax) throw new Error('A block of the voice file is malformed (the download is damaged).');
      continue;
    }
    if (runLen > 0) {
      if (n + runLen > blockMax) throw new Error('A block of the voice file is malformed (the download is damaged).');
      const b = seqToUnseq[mtf[0]];
      unz[b] += runLen;
      tt.fill(b, n, n + runLen);
      n += runLen; runLen = 0; runWeight = 1;
    }
    if (sym === eob) break;
    if (n >= blockMax) throw new Error('A block of the voice file is malformed (the download is damaged).');
    const k = sym - 1;
    const v = mtf[k];
    mtf.copyWithin(1, 0, k);
    mtf[0] = v;
    const b = seqToUnseq[v];
    unz[b]++;
    tt[n++] = b;
  }
  if (origPtr >= n && n > 0) throw new Error('A block of the voice file is malformed (the download is damaged).');

  // Inverse Burrows-Wheeler: tt's low byte holds the last column; the high 24 bits get the "next" pointers.
  const cf = new Int32Array(256);
  let sum = 0;
  for (let i = 0; i < 256; i++) { cf[i] = sum; sum += unz[i]; }
  for (let i = 0; i < n; i++) { const b = tt[i] & 0xff; tt[cf[b]++] |= i << 8; }

  // Walk the chain and undo the first run-length pass (4 equal bytes are followed by a count of further copies).
  // WHY sized to need, grown on demand: the worst case (every byte a 255-long run) is ~58 MB per block, but real data is a few hundred KB over `n`.
  let out = Buffer.allocUnsafe(n + 1024);
  const OUT_CAP = 64 * 1024 * 1024;
  let o = 0, crc = 0xffffffff;
  let tPos = n === 0 ? 0 : tt[origPtr] >>> 8;
  let prev = -1, same = 0;
  const put = (b: number, times: number) => {
    if (o + times > out.length) {
      if (o + times > OUT_CAP) throw new Error('A block of the voice file is malformed (the download is damaged).');
      const bigger = Buffer.allocUnsafe(Math.min(OUT_CAP, Math.max(out.length * 2, o + times)));
      out.copy(bigger, 0, 0, o); out = bigger;
    }
    for (let i = 0; i < times; i++) { out[o++] = b; crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ b) & 0xff]) >>> 0; }
  };
  for (let i = 0; i < n; i++) {
    const e = tt[tPos];
    const b = e & 0xff;
    tPos = e >>> 8;
    if (same === 4) { put(prev, b); same = 0; prev = -1; continue; } // `b` is the repeat count
    if (b === prev) same++; else { same = 1; prev = b; }
    put(b, 1);
  }
  crc = (~crc) >>> 0;
  if (crc !== blockCrc) throw new Error('A block of the voice file did not check out (the download is damaged).');
  return { data: out.subarray(0, o), crc: blockCrc };
}

/** Decompress a .bz2 file, a block at a time. One or several concatenated streams. */
export async function* bunzip2File(file: string): AsyncGenerator<Buffer> {
  const fh = await fsp.open(file, 'r');
  try {
    const bits = new Bits(fh);
    let streams = 0;
    for (;;) {
      await bits.ensure(MAX_BLOCK_BYTES);
      if (streams > 0 && bits.atEnd()) return;
      if (bits.bits(8) !== 0x42 || bits.bits(8) !== 0x5a || bits.bits(8) !== 0x68) {
        if (streams > 0) return; // trailing bytes after the last stream are ignored, as bzip2 does
        throw new Error('This is not a bzip2 file.');
      }
      const level = bits.bits(8) - 0x30;
      if (level < 1 || level > 9) throw new Error('This is not a bzip2 file.');
      let combined = 0;
      for (;;) {
        await bits.ensure(MAX_BLOCK_BYTES);
        const hi = bits.bits(24), lo = bits.bits(24);
        if (hi === BLOCK_MAGIC_HI && lo === BLOCK_MAGIC_LO) {
          const block = decodeBlock(bits, level);
          // The block's own CRC was checked inside (once); fold it into the stream's.
          combined = (((combined << 1) | (combined >>> 31)) ^ block.crc) >>> 0;
          yield block.data;
          // WHY: lets every window and the rest of the app run between two blocks.
          await new Promise<void>((r) => setImmediate(r));
        } else if (hi === END_MAGIC_HI && lo === END_MAGIC_LO) {
          const total = bits.bits(32);
          if (total !== combined) throw new Error('The voice file did not check out at its end (the download is damaged).');
          bits.alignToByte();
          break;
        } else throw new Error('A block of the voice file is malformed (the download is damaged).');
      }
      streams++;
    }
  } finally { await fh.close(); }
}
