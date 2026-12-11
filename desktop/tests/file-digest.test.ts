import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as crypto from 'crypto';
import { fileDigest, sha256Hex } from '../src/main/file-digest';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'file-digest-')); });
afterEach(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }));

describe('fileDigest', () => {
  it('gives the known SHA-256 hex of "abc"', async () => {
    const f = path.join(dir, 'abc'); fs.writeFileSync(f, 'abc');
    expect(await sha256Hex(f)).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('gives SHA-512 in base64, the shape npm publishes', async () => {
    const f = path.join(dir, 'abc'); fs.writeFileSync(f, 'abc');
    expect(await fileDigest(f, { algo: 'sha512', encoding: 'base64' }))
      .toBe(crypto.createHash('sha512').update('abc').digest('base64'));
  });

  // WHY several chunks: a read stream hands over 64 KB at a time, so a helper that
  // dropped or repeated a chunk would still pass on a tiny file.
  it('matches a whole-buffer digest for a file spanning many read chunks', async () => {
    const big = crypto.randomBytes(64 * 1024 * 5 + 123);
    const f = path.join(dir, 'big'); fs.writeFileSync(f, big);
    expect(await sha256Hex(f)).toBe(crypto.createHash('sha256').update(big).digest('hex'));
  });

  it('rejects instead of hanging when the file cannot be read', async () => {
    await expect(sha256Hex(path.join(dir, 'missing'))).rejects.toThrow(/ENOENT/);
  });
});
