// atomic-write.ts — a reader sees the old whole file or the new whole file, never half; a failed write leaves
// no temp file behind; two overlapping writes to one target do not collide on a temp name.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atomicWrite, atomicWriteSync } from '../src/main/atomic-write';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-atomic-')); });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });

describe('atomicWrite', () => {
  it('creates the folder and writes the whole file', async () => {
    const target = path.join(dir, 'deep', 'er', 'file.json');
    await atomicWrite(target, '{"a":1}');
    expect(fs.readFileSync(target, 'utf8')).toBe('{"a":1}');
    expect(fs.readdirSync(path.dirname(target))).toEqual(['file.json']);
  });

  it('two overlapping writes to one file both succeed and leave one of the two contents whole, with no temp file', async () => {
    const target = path.join(dir, 'file.json');
    await Promise.all([atomicWrite(target, 'first'), atomicWrite(target, 'second')]);
    expect(['first', 'second']).toContain(fs.readFileSync(target, 'utf8'));
    expect(fs.readdirSync(dir)).toEqual(['file.json']);
  });

  it('a failed write rethrows, keeps the old file and removes its temp file', async () => {
    const target = path.join(dir, 'file.json');
    await atomicWrite(target, 'old');
    vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(new Error('disk trouble'));
    await expect(atomicWrite(target, 'new')).rejects.toThrow('disk trouble');
    expect(fs.readFileSync(target, 'utf8')).toBe('old');
    expect(fs.readdirSync(dir)).toEqual(['file.json']);
  });
});

describe('atomicWrite when the rename is briefly refused (Windows)', () => {
  it('retries a refused rename until it goes through, and rethrows a refusal that never clears', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-atomic-retry-'));
    const target = path.join(dir, 'file.json');
    const real = fs.promises.rename;
    let refusals = 2;
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (a, b) => {
      if (refusals-- > 0) throw Object.assign(new Error('EPERM: busy'), { code: 'EPERM' });
      return real(a, b);
    });
    try {
      await atomicWrite(target, 'one');
      expect(fs.readFileSync(target, 'utf8')).toBe('one');
      expect(spy).toHaveBeenCalledTimes(3);
      spy.mockImplementation(async () => { throw Object.assign(new Error('EPERM: busy'), { code: 'EPERM' }); });
      await expect(atomicWrite(target, 'two')).rejects.toThrow(/EPERM/);
      expect(fs.readdirSync(dir)).toEqual(['file.json']); // no temp file left behind
    } finally { spy.mockRestore(); fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe.skipIf(process.platform === 'win32')('writing over an existing file', () => {
  it.each([['atomicWrite', atomicWrite], ['atomicWriteSync', atomicWriteSync]])('%s writes through a symlink and keeps the file private', async (_n, write) => {
    const real = path.join(dir, 'real.json');
    const link = path.join(dir, 'link.json');
    fs.writeFileSync(real, 'old', { mode: 0o600 });
    fs.symlinkSync(real, link);
    await write(link, 'new');
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(real, 'utf8')).toBe('new');
    expect(fs.statSync(real).mode & 0o777).toBe(0o600);
  });
});
