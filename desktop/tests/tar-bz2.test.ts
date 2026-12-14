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
  it('safeJoin refuses a name that climbs out', () => {
    expect(() => safeJoin('/a/b', '../../etc/passwd')).toThrow(/outside/);
    expect(safeJoin('/a/b', 'c/d')).toBe('/a/b/c/d');
  });
});
