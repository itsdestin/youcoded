// The streamed .tar.bz2 unpacker (card 267): same files as the real `tar`, nothing outside the folder, other entry kinds refused.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { unpackTarBz2, safeJoin } from '../src/main/voice/tar-bz2';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tarbz2-'));
function walk(d: string, base = d): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) Object.assign(out, walk(p, base)); else out[path.relative(base, p)] = fs.readFileSync(p).toString('hex');
  }
  return out;
}
describe('unpackTarBz2', () => {
  it('writes the same files tar does, including a long name and an empty file', async () => {
    const src = path.join(tmp, 'src'); fs.mkdirSync(path.join(src, 'top', 'a', 'b'), { recursive: true });
    fs.writeFileSync(path.join(src, 'top', 'one.txt'), 'hello');
    fs.writeFileSync(path.join(src, 'top', 'empty'), '');
    fs.writeFileSync(path.join(src, 'top', 'a', 'b', 'x'.repeat(150) + '.bin'), Buffer.alloc(70000, 3));
    fs.writeFileSync(path.join(src, 'top', 'big.bin'), Buffer.from(Array.from({ length: 700000 }, (_, i) => (i * 31) & 255)));
    const arc = path.join(tmp, 'a.tar.bz2');
    execFileSync('tar', ['-cjf', arc, '-C', src, 'top']);
    const out = path.join(tmp, 'out'); fs.mkdirSync(out);
    const r = await unpackTarBz2(arc, out);
    expect(r.files).toBe(4);
    expect(walk(path.join(out, 'top'))).toEqual(walk(path.join(src, 'top')));
  });
  it('refuses a symlink entry', async () => {
    const src = path.join(tmp, 'src2'); fs.mkdirSync(src); fs.writeFileSync(path.join(src, 'f'), 'x'); fs.symlinkSync('f', path.join(src, 'l'));
    const arc = path.join(tmp, 'b.tar.bz2'); execFileSync('tar', ['-cjf', arc, '-C', src, '.']);
    await expect(unpackTarBz2(arc, path.join(tmp, 'out2'))).rejects.toThrow(/does not unpack/);
  });
  it('refuses an oversized long-name entry and a size it cannot read, instead of holding it or treating it as zero', async () => {
    const hdr = (name: string, size: Buffer, type: string) => { const h = Buffer.alloc(512); h.write(name); size.copy(h, 124); h.write(type, 156); h.write('ustar', 257); return h; };
    const sizeOct = (n: number) => Buffer.from(n.toString(8).padStart(11, '0') + ' ');
    const bz = (buf: Buffer, name: string) => { const raw = path.join(tmp, name + '.tar'); fs.writeFileSync(raw, buf); execFileSync('bzip2', ['-kf', raw]); return raw + '.bz2'; };
    const bigMeta = Buffer.concat([hdr('././@LongLink', sizeOct(200000), 'L'), Buffer.alloc(200000 + 312), Buffer.alloc(1024)]);
    await expect(unpackTarBz2(bz(bigMeta, 'bigmeta'), path.join(tmp, 'o3'))).rejects.toThrow(/larger than expected/);
    const b256 = Buffer.alloc(12); b256[0] = 0x80; b256[11] = 5;
    await expect(unpackTarBz2(bz(Buffer.concat([hdr('f', b256, '0'), Buffer.alloc(1024)]), 'b256'), path.join(tmp, 'o4'))).rejects.toThrow(/size/);
  });
  it('safeJoin refuses a name that climbs out', () => {
    expect(() => safeJoin('/a/b', '../../etc/passwd')).toThrow(/outside/);
    expect(safeJoin('/a/b', 'c/d')).toBe('/a/b/c/d');
  });
  // 2026-12-20: the YouCoded basic voice comes as an npm .tgz; the same unpacker reads it, with the same refusals.
  it('reads a .tgz with the same result as tar, and refuses a symlink in it', async () => {
    const src = path.join(tmp, 'src3'); fs.mkdirSync(path.join(src, 'package'), { recursive: true });
    fs.writeFileSync(path.join(src, 'package', 'a.js'), 'x'); fs.writeFileSync(path.join(src, 'package', 'big.data'), Buffer.alloc(900000, 7));
    const arc = path.join(tmp, 'c.tgz'); execFileSync('tar', ['-czf', arc, '-C', src, 'package']);
    const out = path.join(tmp, 'out3'); fs.mkdirSync(out);
    expect((await unpackTarBz2(arc, out, 'gz')).files).toBe(2);
    expect(walk(path.join(out, 'package'))).toEqual(walk(path.join(src, 'package')));
    fs.symlinkSync('a.js', path.join(src, 'package', 'l'));
    const arc2 = path.join(tmp, 'd.tgz'); execFileSync('tar', ['-czf', arc2, '-C', src, 'package']);
    await expect(unpackTarBz2(arc2, path.join(tmp, 'out4'), 'gz')).rejects.toThrow(/does not unpack/);
  });

  // Review nit 10: a gzip file can unpack to far more than it weighs.
  it('refuses an archive whose files add up past the ceiling, before writing them', async () => {
    const h = Buffer.alloc(512);
    h.write('package/huge.bin', 0); h.write('0000644\0', 100); h.write('00000000000\0', 108 + 0); // mode
    h.write((2 * 1024 ** 3).toString(8).padStart(11, '0') + '\0', 124);
    h.write('0', 156); h.write('        ', 148);
    let sum = 0; for (const b of h) sum += b;
    h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    const arc = path.join(tmp, 'huge.tgz'); fs.writeFileSync(arc, require('zlib').gzipSync(h));
    const out = path.join(tmp, 'outhuge'); fs.mkdirSync(out);
    await expect(unpackTarBz2(arc, out, 'gz')).rejects.toThrow(/more than this app allows/);
    expect(fs.existsSync(path.join(out, 'package', 'huge.bin'))).toBe(false);
  });
});
