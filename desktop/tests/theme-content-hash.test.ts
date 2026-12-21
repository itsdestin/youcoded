import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import * as crypto from 'crypto';
import { computeThemeContentHash, computeThemeContentHashes, localHashFor } from '../src/main/theme-content-hash';

describe('computeThemeContentHash', () => {
  let tmp: string;

  beforeAll(async () => {
    tmp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'theme-hash-'));
    await fs.promises.writeFile(
      path.join(tmp, 'manifest.json'),
      JSON.stringify({ name: 'Test', tokens: { canvas: '#fff' } }),
    );
    await fs.promises.mkdir(path.join(tmp, 'assets'));
    await fs.promises.writeFile(path.join(tmp, 'assets', 'a.png'), Buffer.from([1, 2, 3]));
    await fs.promises.writeFile(path.join(tmp, 'assets', 'b.png'), Buffer.from([4, 5, 6]));
  });

  afterAll(async () => {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  });

  it('produces a sha256v2:<hex> hash', async () => {
    const h = await computeThemeContentHash(tmp);
    expect(h).toMatch(/^sha256v2:[0-9a-f]{64}$/);
  });

  it('is stable across calls', async () => {
    const h1 = await computeThemeContentHash(tmp);
    const h2 = await computeThemeContentHash(tmp);
    expect(h1).toBe(h2);
  });

  it('is order-independent for assets', async () => {
    const h1 = await computeThemeContentHash(tmp);
    // Touch mtime by rewriting in reverse — content unchanged, order on disk may shift
    await fs.promises.writeFile(path.join(tmp, 'assets', 'b.png'), Buffer.from([4, 5, 6]));
    await fs.promises.writeFile(path.join(tmp, 'assets', 'a.png'), Buffer.from([1, 2, 3]));
    const h2 = await computeThemeContentHash(tmp);
    expect(h1).toBe(h2);
  });

  it('changes when manifest changes', async () => {
    const h1 = await computeThemeContentHash(tmp);
    await fs.promises.writeFile(
      path.join(tmp, 'manifest.json'),
      JSON.stringify({ name: 'Test2', tokens: { canvas: '#fff' } }),
    );
    const h2 = await computeThemeContentHash(tmp);
    expect(h1).not.toBe(h2);
  });

  it('changes when an asset changes', async () => {
    const h1 = await computeThemeContentHash(tmp);
    await fs.promises.writeFile(path.join(tmp, 'assets', 'a.png'), Buffer.from([9, 9, 9]));
    const h2 = await computeThemeContentHash(tmp);
    expect(h1).not.toBe(h2);
  });

  it('ignores existing contentHash field in manifest', async () => {
    await fs.promises.writeFile(
      path.join(tmp, 'manifest.json'),
      JSON.stringify({ name: 'Test2', tokens: { canvas: '#fff' } }),
    );
    const without = await computeThemeContentHash(tmp);
    await fs.promises.writeFile(
      path.join(tmp, 'manifest.json'),
      JSON.stringify({ name: 'Test2', tokens: { canvas: '#fff' }, contentHash: 'sha256:fake' }),
    );
    const withField = await computeThemeContentHash(tmp);
    expect(without).toBe(withField);
  });

  it('ignores preview.png if present', async () => {
    const h1 = await computeThemeContentHash(tmp);
    await fs.promises.writeFile(path.join(tmp, 'preview.png'), Buffer.from([7, 7, 7]));
    const h2 = await computeThemeContentHash(tmp);
    expect(h1).toBe(h2);
  });

  // Regression: nested manifest values (colours, fonts) used to be ignored by the hash.
  it('changes when a nested manifest value changes', async () => {
    await fs.promises.writeFile(path.join(tmp, 'manifest.json'), JSON.stringify({ name: 'N', tokens: { canvas: '#fff' } }));
    const h1 = await computeThemeContentHash(tmp);
    await fs.promises.writeFile(path.join(tmp, 'manifest.json'), JSON.stringify({ name: 'N', tokens: { canvas: '#000' } }));
    const h2 = await computeThemeContentHash(tmp);
    expect(h1).not.toBe(h2);
  });

  it('ignores key order at every depth', async () => {
    await fs.promises.writeFile(path.join(tmp, 'manifest.json'), '{"name":"N","tokens":{"a":"1","b":"2"}}');
    const h1 = await computeThemeContentHash(tmp);
    await fs.promises.writeFile(path.join(tmp, 'manifest.json'), '{"tokens":{"b":"2","a":"1"},"name":"N"}');
    const h2 = await computeThemeContentHash(tmp);
    expect(h1).toBe(h2);
  });

  // WHY (2026-12-11 fresh review): themes published before the hash fix carry the old hash in the registry.
  // The old-style hash must stay byte-for-byte what earlier versions wrote, or every one of them reads as edited.
  it('keeps the old-style hash exactly as earlier versions computed it', async () => {
    const manifest = { name: 'L', tokens: { canvas: '#123' }, contentHash: 'sha256:x', source: 's', basePath: 'b' };
    await fs.promises.writeFile(path.join(tmp, 'manifest.json'), JSON.stringify(manifest));
    const m: any = { ...manifest }; delete m.contentHash; delete m.source; delete m.basePath;
    const old = crypto.createHash('sha256');
    old.update('manifest:');
    old.update(JSON.stringify(m, Object.keys(m).sort()));
    for (const name of ['a.png', 'b.png']) {
      const data = await fs.promises.readFile(path.join(tmp, 'assets', name));
      old.update(`asset:assets/${name}:${data.length}:`);
      old.update(data);
    }
    expect((await computeThemeContentHashes(tmp)).legacy).toBe(`sha256:${old.digest('hex')}`);
  });

  it('compares a registry hash with the local hash made the same way', async () => {
    const hashes = { current: 'sha256v2:new', legacy: 'sha256:old' };
    expect(localHashFor('sha256v2:abc', hashes)).toBe('sha256v2:new');
    expect(localHashFor('sha256:abc', hashes)).toBe('sha256:old');
    expect(localHashFor(null, hashes)).toBe('sha256:old');
  });

  it('an untouched theme published before the fix still matches; a nested edit to a newly published one does not', async () => {
    await fs.promises.writeFile(path.join(tmp, 'manifest.json'), JSON.stringify({ name: 'P', tokens: { canvas: '#fff' } }));
    const before = await computeThemeContentHashes(tmp);
    // Published by an older version: the registry holds the old-style hash.
    expect(localHashFor(before.legacy, await computeThemeContentHashes(tmp))).toBe(before.legacy);
    // Published now: the registry holds the new hash, and a colour edit shows up.
    await fs.promises.writeFile(path.join(tmp, 'manifest.json'), JSON.stringify({ name: 'P', tokens: { canvas: '#000' } }));
    expect(localHashFor(before.current, await computeThemeContentHashes(tmp))).not.toBe(before.current);
  });
});
