// Pure byte writers: take a whole small file as a Buffer, return a new Buffer
// with the XMP label inside. They never mutate the input and throw LabelError
// when the input is not what it claims to be (writeLabel turns that into
// "no label" and leaves the file alone).
import { LabelError, crc32 } from './xmp';

const fail = (m: string): never => { throw new LabelError(m); };

// ---------- PNG ----------
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function embedPng(buf: Buffer, xmp: Buffer): Buffer {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIG)) fail('not a PNG file');
  // iTXt: keyword NUL, compression flag 0, method 0, language NUL, translated keyword NUL, text
  const data = Buffer.concat([Buffer.from('XML:com.adobe.xmp\0\0\0\0\0', 'latin1'), xmp]);
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write('iTXt', 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  const chunk = Buffer.concat([head, data, crc]);

  let pos = 8;
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('latin1', pos + 4, pos + 8);
    if (pos + 12 + len > buf.length) fail('PNG chunk runs past the end of the file');
    // WHY before IDAT: decoders and metadata tools expect text chunks ahead of the pixel data.
    if (type === 'IDAT') return Buffer.concat([buf.subarray(0, pos), chunk, buf.subarray(pos)]);
    if (type === 'IEND') break;
    pos += 12 + len;
  }
  return fail('PNG has no image data');
}

// ---------- JPEG ----------
const XMP_NS = Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1');

export function embedJpeg(buf: Buffer, xmp: Buffer): Buffer {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) fail('not a JPEG file');
  const segLen = 2 + XMP_NS.length + xmp.length;
  if (segLen > 0xffff) fail('label too large for a JPEG segment');
  let pos = 2;
  // WHY skip APP0: JFIF requires its APP0 to come right after SOI.
  // WHY also Exif: readers expect an Exif APP1 first, right after SOI/JFIF.
  const isExif = (p: number): boolean => buf[p + 1] === 0xe1 && buf.toString('latin1', p + 4, p + 10) === 'Exif\0\0';
  while (buf[pos] === 0xff && (buf[pos + 1] === 0xe0 || isExif(pos))) {
    if (pos + 4 > buf.length) fail('JPEG segment is cut off');
    pos += 2 + buf.readUInt16BE(pos + 2);
  }
  if (pos > buf.length || buf[pos] !== 0xff) fail('JPEG segment lengths do not line up');
  const seg = Buffer.alloc(4);
  seg[0] = 0xff; seg[1] = 0xe1; seg.writeUInt16BE(segLen, 2);
  return Buffer.concat([buf.subarray(0, pos), seg, XMP_NS, xmp, buf.subarray(pos)]);
}

// ---------- RIFF helpers (WebP, WAV) ----------
function riffHeader(buf: Buffer, form: string): number {
  if (buf.length < 12 || buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== form) {
    fail(`not a ${form} file`);
  }
  const end = buf.readUInt32LE(4) + 8;
  if (end > buf.length || end < 12) fail('RIFF size does not match the file');
  return end;
}
function riffChunk(id: string, data: Buffer): Buffer {
  const h = Buffer.alloc(8);
  h.write(id, 0, 'latin1');
  h.writeUInt32LE(data.length, 4);
  // WHY pad: RIFF chunks are word aligned; the pad byte is not counted in the chunk size.
  return Buffer.concat([h, data, data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]);
}
function riffWrap(form: string, body: Buffer): Buffer {
  const h = Buffer.alloc(12);
  h.write('RIFF', 0, 'latin1');
  h.writeUInt32LE(body.length + 4, 4);
  h.write(form, 8, 'latin1');
  return Buffer.concat([h, body]);
}

// ---------- WebP ----------
export function embedWebp(buf: Buffer, xmp: Buffer): Buffer {
  const end = riffHeader(buf, 'WEBP');
  if (end < 20) fail('WebP has no chunks');
  const first = buf.toString('latin1', 12, 16);
  const size = buf.readUInt32LE(16);
  const dataStart = 20;
  if (dataStart + size > end) fail('WebP chunk runs past the end of the file');
  const xmpChunk = riffChunk('XMP ', xmp);
  const rest = buf.subarray(12, end);

  if (first === 'VP8X') {
    if (size < 10) fail('WebP header chunk is too short');
    const body = Buffer.from(rest);
    body[8] |= 0x04; // XMP flag (offset: 8 header bytes of the first chunk)
    return riffWrap('WEBP', Buffer.concat([body, xmpChunk]));
  }

  // Simple file: a bare VP8 / VP8L chunk. XMP needs the extended format, so a
  // VP8X header carrying the canvas size is put in front.
  let flags = 0x04;
  let w: number;
  let h: number;
  if (first === 'VP8 ') {
    if (size < 10 || buf[dataStart + 3] !== 0x9d || buf[dataStart + 4] !== 0x01 || buf[dataStart + 5] !== 0x2a) {
      fail('WebP lossy header not recognised');
    }
    w = buf.readUInt16LE(dataStart + 6) & 0x3fff;
    h = buf.readUInt16LE(dataStart + 8) & 0x3fff;
  } else if (first === 'VP8L') {
    if (size < 5 || buf[dataStart] !== 0x2f) fail('WebP lossless header not recognised');
    const bits = buf.readUInt32LE(dataStart + 1);
    w = (bits & 0x3fff) + 1;
    h = ((bits >>> 14) & 0x3fff) + 1;
    if ((bits >>> 28) & 1) flags |= 0x10; // alpha present
  } else {
    return fail('WebP kind not supported');
  }
  if (w < 1 || h < 1) fail('WebP has no size');
  const x = Buffer.alloc(10);
  x[0] = flags;
  x.writeUIntLE(w - 1, 4, 3);
  x.writeUIntLE(h - 1, 7, 3);
  return riffWrap('WEBP', Buffer.concat([riffChunk('VP8X', x), rest, xmpChunk]));
}

// ---------- WAV ----------
export function embedWav(buf: Buffer, xmp: Buffer): Buffer {
  const end = riffHeader(buf, 'WAVE');
  // Walk the chunks so a file whose sizes do not line up is refused, not "fixed" into worse.
  let pos = 12;
  while (pos < end) {
    if (pos + 8 > end) fail('WAV chunk header is cut off');
    const len = buf.readUInt32LE(pos + 4);
    pos += 8 + len + (len % 2);
    if (pos > end + 1) fail('WAV chunk runs past the end of the file');
  }
  // WHY: some writers leave off the pad after a last odd chunk; add it so _PMX starts word aligned.
  const pad = pos === end + 1 ? Buffer.alloc(1) : Buffer.alloc(0);
  return riffWrap('WAVE', Buffer.concat([buf.subarray(12, end), pad, riffChunk('_PMX', xmp)]));
}

// ---------- MP3 (ID3v2) ----------
function syncsafe(n: number): Buffer {
  return Buffer.from([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]);
}
function fromSyncsafe(b: Buffer, o: number): number {
  return ((b[o] & 0x7f) << 21) | ((b[o + 1] & 0x7f) << 14) | ((b[o + 2] & 0x7f) << 7) | (b[o + 3] & 0x7f);
}

export function embedMp3(buf: Buffer, xmp: Buffer): Buffer {
  // TXXX body: text encoding 0 (Latin-1; the packet is pure ASCII), description, NUL, value.
  const body = Buffer.concat([Buffer.from([0]), Buffer.from('XMP\0', 'latin1'), xmp]);
  const frameHead = (major: number): Buffer => {
    const h = Buffer.alloc(10);
    h.write('TXXX', 0, 'latin1');
    if (major === 4) syncsafe(body.length).copy(h, 4);
    else h.writeUInt32BE(body.length, 4);
    return h;
  };

  if (buf.toString('latin1', 0, 3) === 'ID3') {
    if (buf.length < 10) fail('ID3 tag is cut off');
    const major = buf[3];
    const flags = buf[5];
    // WHY refuse these: an extended header or unsynchronisation changes how frames are laid out;
    // adding one blind could break the existing tag, so the file is left unlabelled instead.
    if (major !== 3 && major !== 4) fail(`ID3v2.${major} is not supported`);
    if (flags & 0xc0) fail('ID3 tag uses an extended header or unsynchronisation');
    if ((buf[6] | buf[7] | buf[8] | buf[9]) & 0x80) fail('ID3 size is not valid');
    const size = fromSyncsafe(buf, 6);
    if (10 + size > buf.length) fail('ID3 tag runs past the end of the file');
    const frame = Buffer.concat([frameHead(major), body]);
    const newSize = size + frame.length;
    if (newSize >= 1 << 28) fail('ID3 tag too large');
    const head = Buffer.from(buf.subarray(0, 10));
    syncsafe(newSize).copy(head, 6);
    return Buffer.concat([head, frame, buf.subarray(10)]);
  }

  // No tag: must at least start like MPEG audio, otherwise this is not an MP3.
  if (buf.length < 4 || buf[0] !== 0xff || (buf[1] & 0xe0) !== 0xe0) fail('not an MP3 file');
  const frame = Buffer.concat([frameHead(4), body]);
  const head = Buffer.concat([Buffer.from([0x49, 0x44, 0x33, 4, 0, 0]), syncsafe(frame.length)]);
  return Buffer.concat([head, frame, buf]);
}

// ---------- WAV from raw PCM (Gemini speech returns bare PCM) ----------
export function pcmToWav(pcm: Buffer, sampleRate = 24000, channels = 1, bits = 16): Buffer {
  const h = Buffer.alloc(44);
  const blockAlign = (channels * bits) / 8;
  h.write('RIFF', 0, 'latin1');
  h.writeUInt32LE(36 + pcm.length + (pcm.length % 2), 4); // pad byte is part of the RIFF
  h.write('WAVEfmt ', 8, 'latin1');
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(channels, 22);
  h.writeUInt32LE(sampleRate, 24);
  h.writeUInt32LE(sampleRate * blockAlign, 28);
  h.writeUInt16LE(blockAlign, 32);
  h.writeUInt16LE(bits, 34);
  h.write('data', 36, 'latin1');
  h.writeUInt32LE(pcm.length, 40);
  // WHY pad: an odd byte count would break word alignment of any chunk added after it.
  return Buffer.concat([h, pcm, pcm.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]);
}
