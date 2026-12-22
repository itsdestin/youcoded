// Readers that walk a labelled file's structure and return the XMP packet.
// They throw on any broken structure (bad CRC, wrong length, bad sizes), so a
// test that reads a file back also proves the writer did not corrupt it.
import * as fs from 'fs/promises';
import { crc32 } from './xmp';
import { walkMp4, XMP_UUID } from './mp4';
import type { LabelKind } from './index';

const bad = (m: string): never => { throw new Error(m); };

function readPng(b: Buffer): string | null {
  let pos = 8;
  let found: string | null = null;
  let sawEnd = false;
  while (pos < b.length) {
    if (pos + 12 > b.length) bad('png chunk header cut off');
    const len = b.readUInt32BE(pos);
    if (pos + 12 + len > b.length) bad('png chunk overruns file');
    if (b.readUInt32BE(pos + 8 + len) !== crc32(b.subarray(pos + 4, pos + 8 + len))) bad('png crc mismatch');
    const type = b.toString('latin1', pos + 4, pos + 8);
    if (type === 'iTXt' && b.toString('latin1', pos + 8, pos + 8 + 17) === 'XML:com.adobe.xmp') {
      found = b.toString('latin1', pos + 8 + 22, pos + 8 + len);
    }
    if (type === 'IEND') sawEnd = true;
    pos += 12 + len;
  }
  if (!sawEnd) bad('png has no IEND');
  return found;
}

function readJpeg(b: Buffer): string | null {
  if (b[0] !== 0xff || b[1] !== 0xd8) bad('jpeg has no SOI');
  const ns = 'http://ns.adobe.com/xap/1.0/\0';
  let pos = 2;
  while (pos + 4 <= b.length && b[pos] === 0xff) {
    const marker = b[pos + 1];
    if (marker === 0xda || marker === 0xd9) return null; // reached image data without a label
    const len = b.readUInt16BE(pos + 2);
    if (pos + 2 + len > b.length) bad('jpeg segment overruns file');
    if (marker === 0xe1 && b.toString('latin1', pos + 4, pos + 4 + ns.length) === ns) {
      return b.toString('latin1', pos + 4 + ns.length, pos + 2 + len);
    }
    pos += 2 + len;
  }
  return bad('jpeg segments do not line up');
}

function readRiff(b: Buffer, form: string, id: string): string | null {
  if (b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== form) bad('not riff ' + form);
  if (b.readUInt32LE(4) + 8 !== b.length) bad('riff size mismatch');
  if (b.length % 2) bad('riff not word aligned');
  let pos = 12;
  let found: string | null = null;
  while (pos < b.length) {
    if (pos + 8 > b.length) bad('riff chunk header cut off');
    const len = b.readUInt32LE(pos + 4);
    if (pos + 8 + len > b.length) bad('riff chunk overruns file');
    if (b.toString('latin1', pos, pos + 4) === id) found = b.toString('latin1', pos + 8, pos + 8 + len);
    pos += 8 + len + (len % 2);
  }
  if (pos !== b.length) bad('riff chunks do not tile the file');
  return found;
}

function readWebp(b: Buffer): string | null {
  const xmp = readRiff(b, 'WEBP', 'XMP ');
  if (xmp !== null) {
    if (b.toString('latin1', 12, 16) !== 'VP8X') bad('webp XMP without VP8X');
    if (!(b[20] & 0x04)) bad('webp XMP flag not set');
  }
  return xmp;
}

function readMp3(b: Buffer): string | null {
  if (b.toString('latin1', 0, 3) !== 'ID3') return null;
  const major = b[3];
  const size = ((b[6] & 0x7f) << 21) | ((b[7] & 0x7f) << 14) | ((b[8] & 0x7f) << 7) | (b[9] & 0x7f);
  if (10 + size > b.length) bad('id3 overruns file');
  let pos = 10;
  let found: string | null = null;
  while (pos + 10 <= 10 + size && b[pos] !== 0) {
    const len = major === 4
      ? ((b[pos + 4] & 0x7f) << 21) | ((b[pos + 5] & 0x7f) << 14) | ((b[pos + 6] & 0x7f) << 7) | (b[pos + 7] & 0x7f)
      : b.readUInt32BE(pos + 4);
    if (pos + 10 + len > 10 + size) bad('id3 frame overruns tag');
    if (b.toString('latin1', pos, pos + 4) === 'TXXX') {
      const body = b.toString('latin1', pos + 11, pos + 10 + len);
      if (body.startsWith('XMP\0')) found = body.slice(4);
    }
    pos += 10 + len;
  }
  return found;
}

function readMp4Buffer(b: Buffer): string | null {
  let pos = 0;
  let found: string | null = null;
  while (pos < b.length) {
    if (pos + 8 > b.length) bad('mp4 box cut off');
    const size = b.readUInt32BE(pos);
    if (size < 8 || pos + size > b.length) bad('mp4 box size mismatch');
    if (b.toString('latin1', pos + 4, pos + 8) === 'uuid' && b.subarray(pos + 8, pos + 24).equals(XMP_UUID)) {
      found = b.toString('latin1', pos + 24, pos + size);
    }
    pos += size;
  }
  return found;
}

export function readLabel(buf: Buffer, kind: LabelKind): string | null {
  switch (kind) {
    case 'png': return readPng(buf);
    case 'jpeg': return readJpeg(buf);
    case 'webp': return readWebp(buf);
    case 'wav': return readRiff(buf, 'WAVE', '_PMX');
    case 'mp3': return readMp3(buf);
    case 'mp4': return readMp4Buffer(buf);
  }
}

/** Streaming MP4 reader for big files: header walk plus one read of the label box. */
export async function readMp4Label(filePath: string): Promise<string | null> {
  const fh = await fs.open(filePath, 'r');
  try {
    const { size } = await fh.stat();
    const boxes = await walkMp4(fh, size);
    for (const bx of boxes) {
      if (bx.type !== 'uuid') continue;
      const buf = Buffer.alloc(Math.min(bx.size, 1 << 20));
      await fh.read(buf, 0, buf.length, bx.pos);
      if (buf.subarray(8, 24).equals(XMP_UUID)) return buf.toString('latin1', 24);
    }
    return null;
  } finally {
    await fh.close();
  }
}
