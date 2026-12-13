// Tests for the "AI-made" label writers (src/main/media/label). Every format is
// built from minimal valid bytes made right here, labelled through the single
// async entry, then read back with an independent structure walk (CRCs, segment
// lengths, RIFF sizes, box sizes) so a writer that corrupts the file fails.
import { describe, it, expect } from 'vitest';
import * as fs from 'fs/promises';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import { writeLabel, pcmToWav, DIGITAL_SOURCE_TYPE } from '../src/main/media/label';
import { readLabel, readMp4Label } from '../src/main/media/label/read';

const INFO = { maker: 'Gemini "Nano" & <Co> é', madeAt: '2026-12-13T10:20:30.000Z' };

// ---- fixture builders (independent of the code under test) ----
function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(Buffer.concat([head.subarray(4), data])) >>> 0, 0);
  return Buffer.concat([head, data, crc]);
}
function makePng(): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(Buffer.from([0, 255, 0, 0, 255]))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}
function makeJpeg(withJfif: boolean): Buffer {
  const parts = [Buffer.from([0xff, 0xd8])];
  if (withJfif) {
    parts.push(Buffer.from([0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]));
  }
  // a DQT-ish segment, scan data, EOI
  parts.push(Buffer.from([0xff, 0xdb, 0, 4, 1, 2]), Buffer.from([0xff, 0xda, 0, 3, 0, 0x11, 0x22]), Buffer.from([0xff, 0xd9]));
  return Buffer.concat(parts);
}
function riff(form: string, chunks: Buffer[]): Buffer {
  const body = Buffer.concat([Buffer.from(form, 'latin1'), ...chunks]);
  const h = Buffer.alloc(8);
  h.write('RIFF', 0, 'latin1'); h.writeUInt32LE(body.length, 4);
  return Buffer.concat([h, body]);
}
function rchunk(id: string, data: Buffer): Buffer {
  const h = Buffer.alloc(8);
  h.write(id, 0, 'latin1'); h.writeUInt32LE(data.length, 4);
  return Buffer.concat([h, data, data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]);
}
function vp8Payload(w: number, h: number): Buffer {
  const b = Buffer.alloc(11); // odd length on purpose: exercises padding
  b[3] = 0x9d; b[4] = 0x01; b[5] = 0x2a; b.writeUInt16LE(w, 6); b.writeUInt16LE(h, 8);
  return b;
}
function vp8lPayload(w: number, h: number, alpha: boolean): Buffer {
  const b = Buffer.alloc(8);
  b[0] = 0x2f; b.writeUInt32LE(((w - 1) | ((h - 1) << 14) | ((alpha ? 1 : 0) << 28)) >>> 0, 1);
  return b;
}
function makeWebp(kind: 'vp8' | 'vp8l' | 'vp8x'): Buffer {
  if (kind === 'vp8') return riff('WEBP', [rchunk('VP8 ', vp8Payload(37, 21))]);
  if (kind === 'vp8l') return riff('WEBP', [rchunk('VP8L', vp8lPayload(300, 200, true))]);
  const x = Buffer.alloc(10);
  x[0] = 0x10; x.writeUIntLE(63, 4, 3); x.writeUIntLE(31, 7, 3);
  return riff('WEBP', [rchunk('VP8X', x), rchunk('VP8 ', vp8Payload(64, 32))]);
}
function makeWav(): Buffer {
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(1, 0); fmt.writeUInt16LE(1, 2); fmt.writeUInt32LE(24000, 4);
  fmt.writeUInt32LE(48000, 8); fmt.writeUInt16LE(2, 12); fmt.writeUInt16LE(16, 14);
  return riff('WAVE', [rchunk('fmt ', fmt), rchunk('data', Buffer.alloc(7))]); // odd data -> pad byte
}
function syncsafe(n: number): Buffer {
  return Buffer.from([(n >> 21) & 0x7f, (n >> 14) & 0x7f, (n >> 7) & 0x7f, n & 0x7f]);
}
function mpegFrames(): Buffer {
  return Buffer.concat([Buffer.from([0xff, 0xfb, 0x90, 0x00]), Buffer.alloc(100)]);
}
function makeMp3(id3: 'none' | 'v24' | 'v23'): Buffer {
  if (id3 === 'none') return mpegFrames();
  const text = Buffer.concat([Buffer.from([0]), Buffer.from('Hello'), Buffer.alloc(1)]);
  const fh = Buffer.alloc(10);
  fh.write('TIT2', 0, 'latin1');
  if (id3 === 'v24') syncsafe(text.length).copy(fh, 4); else fh.writeUInt32BE(text.length, 4);
  const frame = Buffer.concat([fh, text]);
  const pad = Buffer.alloc(20); // padding after frames
  const head = Buffer.concat([Buffer.from('ID3'), Buffer.from([id3 === 'v24' ? 4 : 3, 0, 0]), syncsafe(frame.length + pad.length)]);
  return Buffer.concat([head, frame, pad, mpegFrames()]);
}
function box(type: string, payload: Buffer): Buffer {
  const h = Buffer.alloc(8);
  h.writeUInt32BE(payload.length + 8, 0); h.write(type, 4, 'latin1');
  return Buffer.concat([h, payload]);
}
function makeMp4(): Buffer {
  return Buffer.concat([
    box('ftyp', Buffer.concat([Buffer.from('isom'), Buffer.alloc(4), Buffer.from('isom')])),
    box('moov', Buffer.alloc(24)),
    box('mdat', Buffer.alloc(50)),
  ]);
}

async function tmp(name: string, bytes?: Buffer): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ml-'));
  const p = path.join(dir, name);
  if (bytes) await fs.writeFile(p, bytes);
  return p;
}
function expectLabel(xmp: string | null) {
  expect(xmp).not.toBeNull();
  const x = xmp as string;
  expect(x).toContain(DIGITAL_SOURCE_TYPE);
  expect(DIGITAL_SOURCE_TYPE).toBe('http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia');
  expect(x).toContain('YouCoded');
  expect(x).toContain(INFO.madeAt);
  // maker is XML-escaped and ASCII-only so every container can carry it
  expect(x).toContain('Gemini &quot;Nano&quot; &amp; &lt;Co&gt; &#xE9;');
  expect(/^[\x00-\x7f]*$/.test(x)).toBe(true);
}

describe('writeLabel: buffer formats', () => {
  const cases: Array<[string, 'png' | 'jpeg' | 'webp' | 'mp3' | 'wav', string, Buffer]> = [
    ['png', 'png', 'a.png', makePng()],
    ['jpeg with JFIF', 'jpeg', 'a.jpg', makeJpeg(true)],
    ['jpeg bare', 'jpeg', 'b.jpg', makeJpeg(false)],
    ['webp simple VP8', 'webp', 'a.webp', makeWebp('vp8')],
    ['webp simple VP8L', 'webp', 'b.webp', makeWebp('vp8l')],
    ['webp extended', 'webp', 'c.webp', makeWebp('vp8x')],
    ['mp3 no tag', 'mp3', 'a.mp3', makeMp3('none')],
    ['mp3 ID3v2.4', 'mp3', 'b.mp3', makeMp3('v24')],
    ['mp3 ID3v2.3', 'mp3', 'c.mp3', makeMp3('v23')],
    ['wav', 'wav', 'a.wav', makeWav()],
  ];
  for (const [label, kind, name, bytes] of cases) {
    it(`labels ${label} and the file still parses`, async () => {
      const p = await tmp(name, bytes);
      expect(await writeLabel(p, kind, INFO)).toEqual({ labelled: true });
      const out = await fs.readFile(p);
      expect(out.length).toBeGreaterThan(bytes.length);
      expectLabel(readLabel(out, kind)); // readLabel walks the structure and throws if it is broken
      const dir = await fs.readdir(path.dirname(p));
      expect(dir).toEqual([name]); // no temp file left behind
    });
  }

  it('png: the label sits before IDAT', async () => {
    const p = await tmp('x.png', makePng());
    await writeLabel(p, 'png', INFO);
    const s = (await fs.readFile(p)).toString('latin1');
    expect(s.indexOf('XML:com.adobe.xmp')).toBeGreaterThan(0);
    expect(s.indexOf('XML:com.adobe.xmp')).toBeLessThan(s.indexOf('IDAT'));
  });

  it('jpeg: label goes after JFIF APP0 and image bytes are untouched', async () => {
    const src = makeJpeg(true);
    const p = await tmp('x.jpg', src);
    await writeLabel(p, 'jpeg', INFO);
    const out = await fs.readFile(p);
    expect(out.subarray(0, 20).equals(src.subarray(0, 20))).toBe(true);
    expect(out.subarray(out.length - (src.length - 20)).equals(src.subarray(20))).toBe(true);
  });

  it('webp: simple files become VP8X with the right canvas and XMP flag', async () => {
    for (const [k, w, h, alpha] of [['vp8', 37, 21, false], ['vp8l', 300, 200, true]] as const) {
      const p = await tmp(`${k}.webp`, makeWebp(k));
      await writeLabel(p, 'webp', INFO);
      const out = await fs.readFile(p);
      expect(out.toString('latin1', 12, 16)).toBe('VP8X');
      expect(out[20] & 0x04).toBe(0x04);
      expect(!!(out[20] & 0x10)).toBe(alpha);
      expect(out.readUIntLE(24, 3) + 1).toBe(w);
      expect(out.readUIntLE(27, 3) + 1).toBe(h);
    }
  });

  it('webp extended: keeps the old flags and canvas, adds XMP', async () => {
    const p = await tmp('e.webp', makeWebp('vp8x'));
    await writeLabel(p, 'webp', INFO);
    const out = await fs.readFile(p);
    expect(out[20]).toBe(0x14);
    expect(out.readUIntLE(24, 3)).toBe(63);
  });

  it('mp3: keeps existing tag frames; v2.3 file stays v2.3', async () => {
    const p = await tmp('t.mp3', makeMp3('v23'));
    await writeLabel(p, 'mp3', INFO);
    const out = await fs.readFile(p);
    expect(out[3]).toBe(3);
    expect(out.toString('latin1')).toContain('TIT2');
  });

  it('wav: odd-sized data stays word aligned', async () => {
    const p = await tmp('w.wav', makeWav());
    await writeLabel(p, 'wav', INFO);
    const out = await fs.readFile(p);
    expect(out.length % 2).toBe(0);
    expect(out.toString('latin1')).toContain('_PMX');
  });
});

describe('writeLabel: failing soft', () => {
  const bad: Array<[string, 'png' | 'jpeg' | 'webp' | 'mp3' | 'wav' | 'mp4', Buffer]> = [
    ['png', 'png', Buffer.from('definitely not a png file at all')],
    ['png truncated', 'png', makePng().subarray(0, 40)],
    ['jpeg', 'jpeg', Buffer.from('nope nope nope')],
    ['webp', 'webp', Buffer.from('RIFFxxxxWEBPjunkjunkjunk')],
    ['mp3', 'mp3', Buffer.from('this is plain text, not audio')],
    ['wav', 'wav', Buffer.from('RIFF\x10\x00\x00\x00WAVEjunk')],
    ['mp4', 'mp4', Buffer.from('not a video, just words here')],
    ['empty', 'png', Buffer.alloc(0)],
  ];
  for (const [label, kind, bytes] of bad) {
    it(`${label}: returns labelled:false and leaves the bytes identical`, async () => {
      const p = await tmp('bad.bin', bytes);
      const r = await writeLabel(p, kind, INFO);
      expect(r.labelled).toBe(false);
      expect((r as { reason: string }).reason.length).toBeGreaterThan(0);
      expect((await fs.readFile(p)).equals(bytes)).toBe(true);
      expect(await fs.readdir(path.dirname(p))).toEqual(['bad.bin']);
    });
  }

  it('a missing file is labelled:false, not a throw', async () => {
    const r = await writeLabel('/nonexistent-dir/none.png', 'png', INFO);
    expect(r.labelled).toBe(false);
  });
});

describe('pcmToWav', () => {
  it('wraps raw PCM in a valid 24 kHz mono 16-bit header', () => {
    const pcm = Buffer.alloc(100, 1);
    const w = pcmToWav(pcm);
    expect(w.length).toBe(144);
    expect(w.toString('latin1', 0, 4)).toBe('RIFF');
    expect(w.readUInt32LE(4)).toBe(136);
    expect(w.readUInt16LE(20)).toBe(1);
    expect(w.readUInt16LE(22)).toBe(1);
    expect(w.readUInt32LE(24)).toBe(24000);
    expect(w.readUInt32LE(28)).toBe(48000);
    expect(w.readUInt16LE(32)).toBe(2);
    expect(w.readUInt16LE(34)).toBe(16);
    expect(w.readUInt32LE(40)).toBe(100);
    expect(readLabel(w, 'wav')).toBeNull(); // a valid WAV with no label
  });
  it('honours other rates, channels and depths', () => {
    const w = pcmToWav(Buffer.alloc(8), 16000, 2, 8);
    expect(w.readUInt32LE(24)).toBe(16000);
    expect(w.readUInt32LE(28)).toBe(32000);
    expect(w.readUInt16LE(32)).toBe(2);
  });
});

describe('mp4', () => {
  it('appends a uuid box at the top level', async () => {
    const src = makeMp4();
    const p = await tmp('v.mp4', src);
    expect(await writeLabel(p, 'mp4', INFO)).toEqual({ labelled: true });
    const out = await fs.readFile(p);
    expect(out.subarray(0, src.length).equals(src)).toBe(true);
    expectLabel(readLabel(out, 'mp4'));
    expect(out.subarray(src.length + 8, src.length + 24).toString('hex')).toBe('be7acfcb97a942e89c71999491e3afac');
  });

  it('works on a 3 GiB sparse file without reading it into memory', async () => {
    const ftyp = box('ftyp', Buffer.concat([Buffer.from('isom'), Buffer.alloc(4), Buffer.from('isom')]));
    const total = 3 * 1024 ** 3;
    const mdatHead = Buffer.alloc(16);
    mdatHead.writeUInt32BE(1, 0); mdatHead.write('mdat', 4, 'latin1');
    mdatHead.writeBigUInt64BE(BigInt(total - ftyp.length), 8);
    const p = await tmp('big.mp4');
    const fh = await fs.open(p, 'w');
    await fh.write(Buffer.concat([ftyp, mdatHead]), 0, ftyp.length + 16, 0);
    await fh.truncate(total); // sparse: no disk used, and reading it all would exceed Buffer limits
    await fh.close();
    const before = process.memoryUsage().rss;
    expect(await writeLabel(p, 'mp4', INFO)).toEqual({ labelled: true });
    expect(process.memoryUsage().rss - before).toBeLessThan(200 * 1024 * 1024);
    expect((await fs.stat(p)).size).toBeGreaterThan(total);
    expectLabel(await readMp4Label(p)); // streaming reader walks boxes with small reads
  });

  it('a box that overruns the file fails soft and leaves the file alone', async () => {
    const good = makeMp4();
    const bad = good.subarray(0, good.length - 10); // mdat now claims more than exists
    const p = await tmp('cut.mp4', bad);
    const r = await writeLabel(p, 'mp4', INFO);
    expect(r.labelled).toBe(false);
    expect((await fs.readFile(p)).equals(bad)).toBe(true);
  });
});

// ---- reviewer follow-ups ----
import { appendMp4Label } from '../src/main/media/label/mp4';
import { buildXmp } from '../src/main/media/label/xmp';

describe('mp4 short and failed writes', () => {
  // A handle that really works but hands back short counts, like a nearly full disk.
  async function openShort(p: string, perCall: number, failAfter = Infinity) {
    const real = await fs.open(p, 'r+');
    let calls = 0;
    return new Proxy(real, {
      get(t, k) {
        if (k === 'write') {
          return async (buf: Buffer, off: number, len: number, pos: number) => {
            if (++calls > failAfter) return { bytesWritten: 0, buffer: buf };
            return t.write(buf, off, Math.min(len, perCall), pos);
          };
        }
        // WHY Reflect.get: indexing through `never` typechecked as never and broke `tsc` on tests.
        const v: unknown = Reflect.get(t, k);
        return typeof v === 'function' ? v.bind(t) : v;
      },
    }) as unknown as fs.FileHandle;
  }

  it('keeps writing until the whole box is on disk', async () => {
    const src = makeMp4();
    const p = await tmp('s.mp4', src);
    await appendMp4Label(p, buildXmp(INFO), async (f) => openShort(f, 7));
    expectLabel(readLabel(await fs.readFile(p), 'mp4'));
  });

  it('a write that stops making progress truncates back and fails', async () => {
    const src = makeMp4();
    const p = await tmp('f.mp4', src);
    await expect(appendMp4Label(p, buildXmp(INFO), async (f) => openShort(f, 7, 2))).rejects.toThrow();
    expect((await fs.readFile(p)).equals(src)).toBe(true);
  });

  it('rejects a 64-bit box size smaller than its own header', async () => {
    const ftyp = box('ftyp', Buffer.concat([Buffer.from('isom'), Buffer.alloc(8)]));
    const weird = Buffer.alloc(16);
    weird.writeUInt32BE(1, 0); weird.write('free', 4, 'latin1'); weird.writeBigUInt64BE(4n, 8);
    const bytes = Buffer.concat([ftyp, weird, Buffer.alloc(40)]);
    const p = await tmp('w.mp4', bytes);
    expect((await writeLabel(p, 'mp4', INFO)).labelled).toBe(false);
    expect((await fs.readFile(p)).equals(bytes)).toBe(true);
  });
});

describe('wav padding', () => {
  it('pcmToWav with odd PCM counts the pad byte in the RIFF size', () => {
    const w = pcmToWav(Buffer.alloc(5));
    expect(w.length).toBe(50);
    expect(w.readUInt32LE(4) + 8).toBe(w.length);
    expect(w.readUInt32LE(40)).toBe(5);
    expect(readLabel(w, 'wav')).toBeNull();
  });
  it('labels an odd-PCM wav and the result still parses', async () => {
    const p = await tmp('o.wav', pcmToWav(Buffer.alloc(5)));
    expect(await writeLabel(p, 'wav', INFO)).toEqual({ labelled: true });
    expectLabel(readLabel(await fs.readFile(p), 'wav'));
  });
  it('repairs a file whose last odd chunk is missing its pad byte', async () => {
    const fmt = Buffer.alloc(16);
    const d = Buffer.alloc(8);
    d.write('data', 0, 'latin1'); d.writeUInt32LE(3, 4);
    const body = Buffer.concat([Buffer.from('WAVE'), Buffer.from([0x66, 0x6d, 0x74, 0x20, 16, 0, 0, 0]), fmt, d, Buffer.alloc(3)]);
    const h = Buffer.alloc(8);
    h.write('RIFF', 0, 'latin1'); h.writeUInt32LE(body.length, 4);
    const p = await tmp('m.wav', Buffer.concat([h, body]));
    expect(await writeLabel(p, 'wav', INFO)).toEqual({ labelled: true });
    expectLabel(readLabel(await fs.readFile(p), 'wav'));
  });
});

describe('jpeg with Exif', () => {
  it('keeps the Exif segment first', async () => {
    const exif = Buffer.concat([Buffer.from([0xff, 0xe1, 0, 12]), Buffer.from('Exif\0\0', 'latin1'), Buffer.alloc(4)]);
    const src = Buffer.concat([Buffer.from([0xff, 0xd8]), exif, makeJpeg(false).subarray(2)]);
    const p = await tmp('x.jpg', src);
    expect(await writeLabel(p, 'jpeg', INFO)).toEqual({ labelled: true });
    const out = await fs.readFile(p);
    expect(out.subarray(2, 2 + exif.length).equals(exif)).toBe(true);
    expectLabel(readLabel(out, 'jpeg'));
  });
});

describe('xmp text cleaning', () => {
  it('drops characters XML cannot hold instead of writing illegal references', () => {
    const x = buildXmp({ maker: 'a\ud800b￾c￿d\x7fe\x01f😀', madeAt: 'x' }).toString('latin1');
    expect(x).toContain('yc:Maker="abcdef&#x1F600;"');
  });
});

describe('already labelled files', () => {
  it('a second label is a no-op for every format', async () => {
    const kinds: Array<['png' | 'jpeg' | 'webp' | 'mp3' | 'wav' | 'mp4', Buffer]> = [
      ['png', makePng()], ['jpeg', makeJpeg(true)], ['webp', makeWebp('vp8')],
      ['mp3', makeMp3('none')], ['wav', makeWav()], ['mp4', makeMp4()],
    ];
    for (const [kind, bytes] of kinds) {
      const p = await tmp(`d.${kind}`, bytes);
      await writeLabel(p, kind, INFO);
      const once = await fs.readFile(p);
      expect(await writeLabel(p, kind, { maker: 'Other', madeAt: '2027-01-01T00:00:00.000Z' })).toEqual({ labelled: true });
      expect((await fs.readFile(p)).equals(once)).toBe(true);
    }
  });
});
