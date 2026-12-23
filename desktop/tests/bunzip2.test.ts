// The in-app bzip2 reader (card 267, read-aloud tiers): its output must equal the real `bzip2 -d`, byte for byte, and a damaged file must fail loudly.
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { bunzip2File } from '../src/main/voice/bunzip2';

const hasBzip2 = (() => { try { execFileSync('bzip2', ['--help'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bunzip2-'));
async function readAll(f: string): Promise<Buffer> { const parts: Buffer[] = []; for await (const b of bunzip2File(f)) parts.push(b); return Buffer.concat(parts); }
function pack(name: string, data: Buffer, level = 9): string {
  const raw = path.join(tmp, name); fs.writeFileSync(raw, data);
  execFileSync('bzip2', [`-${level}`, '-f', raw]);
  return `${raw}.bz2`;
}

describe.skipIf(!hasBzip2)('bunzip2File', () => {
  it('matches bzip2 on text, runs of one byte, random bytes and an empty file', async () => {
    const rnd = Buffer.alloc(300000); let s = 12345; for (let i = 0; i < rnd.length; i++) { s = (s * 1103515245 + 12345) & 0x7fffffff; rnd[i] = s >> 16; }
    const cases: Array<[string, Buffer]> = [
      ['text', Buffer.from('The quick brown fox jumps over the lazy dog. '.repeat(5000))],
      ['runs', Buffer.concat([Buffer.alloc(100000, 7), Buffer.from('abc'), Buffer.alloc(1000, 0), Buffer.alloc(5, 9)])],
      ['random', rnd],
      ['one', Buffer.from('x')],
      ['empty', Buffer.alloc(0)],
    ];
    for (const [name, data] of cases) expect((await readAll(pack(name, data))).equals(data), name).toBe(true);
  });
  it('reads a file that spans several blocks (level 1 = 100 kB blocks)', async () => {
    const data = Buffer.alloc(1_500_000); let s = 7; for (let i = 0; i < data.length; i++) { s = (s * 1103515245 + 12345) & 0x7fffffff; data[i] = (s >> 20) & 0x0f; }
    expect((await readAll(pack('multi', data, 1))).equals(data)).toBe(true);
  });
  it('reads two streams stuck together', async () => {
    const a = Buffer.from('first part '.repeat(100)), b = Buffer.from('second part '.repeat(100));
    const f = path.join(tmp, 'two.bz2');
    fs.writeFileSync(f, Buffer.concat([fs.readFileSync(pack('a', a)), fs.readFileSync(pack('b', b))]));
    expect((await readAll(f)).equals(Buffer.concat([a, b]))).toBe(true);
  });
  it('refuses a file that is not bzip2, and a damaged one', async () => {
    const junk = path.join(tmp, 'junk.bz2'); fs.writeFileSync(junk, 'not a bzip2 file at all');
    await expect(readAll(junk)).rejects.toThrow(/not in the expected format/);
    const good = fs.readFileSync(pack('dmg', Buffer.from('hello world '.repeat(3000))));
    good[Math.floor(good.length / 2)] ^= 0x55;
    const bad = path.join(tmp, 'bad.bz2'); fs.writeFileSync(bad, good);
    await expect(readAll(bad)).rejects.toThrow(/damaged|did not check|malformed/);
  });
});
