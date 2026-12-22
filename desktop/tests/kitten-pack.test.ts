// The step that turns a downloaded KittenTTS 2 language pack into what our speech engine reads (src/main/voice/kitten-pack.ts), and the pins behind it.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs'; import * as os from 'os'; import * as path from 'path';
import { convertKittenPack, onnxMetadata, readSpeakers, tokensText } from '../src/main/voice/kitten-pack';
import { packFileSet, packMb, modelDirFor, basicModelDir } from '../src/main/voice/tts-pin';
import { BASIC_PACK_MB, BASIC_LANGS, BASIC_VOICES_BY_LANG, basicSpeaker, parseBasicByLang, parseBasicVoice } from '../src/shared/tts-types';

const BYTES = 510 * 256 * 4;
function npy(fill: number, bytes = BYTES, descr = '<f4'): Buffer {
  const head = Buffer.from(`{'descr': '${descr}', 'fortran_order': False, 'shape': (510, 256), }\n`);
  const pre = Buffer.from([0x93, 0x4e, 0x55, 0x4d, 0x50, 0x59, 1, 0, 0, 0]); pre.writeUInt16LE(head.length, 8);
  return Buffer.concat([pre, head, Buffer.alloc(bytes, fill)]);
}
/** A stored (uncompressed) zip, as numpy writes. */
function zip(files: Record<string, Buffer>): Buffer {
  const parts: Buffer[] = [], dir: Buffer[] = []; let at = 0;
  for (const [name, body] of Object.entries(files)) {
    const n = Buffer.from(name); const l = Buffer.alloc(30); l.writeUInt32LE(0x04034b50, 0); l.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt32LE(body.length, 20); c.writeUInt32LE(body.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(at, 42);
    parts.push(l, n, body); dir.push(c, n); at += 30 + n.length + body.length;
  }
  const d = Buffer.concat(dir); const e = Buffer.alloc(22); e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(Object.keys(files).length, 10); e.writeUInt32LE(d.length, 12); e.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, d, e]);
}
let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kitten-pack-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }));

describe('convertKittenPack', () => {
  it('writes the speakers in the order the app lists them, the symbols, and the settings after an untouched model', async () => {
    fs.writeFileSync(path.join(dir, 'model.onnx'), 'MODEL');
    fs.writeFileSync(path.join(dir, 'voices.npz'), zip({ 'pablo.npy': npy(2), 'sofia.npy': npy(1) }));
    fs.writeFileSync(path.join(dir, 'vocab.json'), JSON.stringify({ a: 5, ' ': 7 }));
    await convertKittenPack(dir, { model: 'model.onnx', espeak: 'es-419', speakers: ['sofia', 'pablo'] });
    const v = fs.readFileSync(path.join(dir, 'voices.bin'));
    expect([v.length, v[0], v[BYTES]]).toEqual([2 * BYTES, 1, 2]);
    expect(fs.readFileSync(path.join(dir, 'tokens.txt'), 'utf8')).toBe('$ 0\na 5\n  7\n');
    const m = fs.readFileSync(path.join(dir, 'model.onnx'), 'latin1');
    expect(m.startsWith('MODEL')).toBe(true); expect(m).toContain('es-419'); expect(m).toContain('sofia,pablo');
    expect(fs.readdirSync(dir).sort()).toEqual(['model.onnx', 'tokens.txt', 'voices.bin']);
  });
  it('refuses a pack that is not what we pinned instead of making noise', () => {
    expect(() => readSpeakers(zip({ 'sofia.npy': npy(1) }), ['elena'])).toThrow(/no speaker called elena/);
    expect(() => readSpeakers(zip({ 'sofia.npy': npy(1, 100) }), ['sofia'])).toThrow(/expected form/);
    expect(() => readSpeakers(zip({ 'sofia.npy': npy(1, BYTES, '<f8') }), ['sofia'])).toThrow(/expected form/);
    expect(() => readSpeakers(Buffer.alloc(50), ['sofia'])).toThrow(/not a readable archive/);
  });
  it('writes settings as protobuf field 14 entries', () => {
    expect([...onnxMetadata({ a: 'b' })]).toEqual([0x72, 6, 0x0a, 1, 97, 0x12, 1, 98]);
    expect(tokensText({ x: 1 })).toBe('$ 0\nx 1\n');
  });
});

describe('the language packs', () => {
  it('each has its own folder, every file pinned, and is about 20 MB (27 with the pronunciation data)', () => {
    for (const l of BASIC_LANGS) {
      if (l === 'en') { expect(modelDirFor('/u', l)).toBe(basicModelDir('/u')); continue; }
      const s = packFileSet('/u', l);
      expect(s.rootDir.endsWith(`basic-voice-${l}`)).toBe(true);
      expect(s.files.every((f) => /^[0-9a-f]{64}$/.test(f.digest.digest) && f.url.includes('/resolve/0843ae6'))).toBe(true);
      expect(Math.abs(packMb(l, false) - BASIC_PACK_MB)).toBeLessThanOrEqual(1); expect(packMb(l, true)).toBeLessThanOrEqual(27);
    }
  });
  it('a voice id names its language and speaker, and nothing outside the list gets through', () => {
    expect(basicSpeaker('fr/nicolas')).toEqual({ lang: 'fr', sid: 2 });
    expect(basicSpeaker('6')).toEqual({ lang: 'en', sid: 6 });
    expect(parseBasicVoice('es/../x')).toBeNull();
    expect(parseBasicByLang({ es: 'es/elena', fr: 'es/elena', xx: '1', en: '9' })).toEqual({ es: 'es/elena' });
    const all = BASIC_LANGS.flatMap((l) => BASIC_VOICES_BY_LANG[l].map((v) => v.id)); expect(new Set(all).size).toBe(all.length);
  });
});
