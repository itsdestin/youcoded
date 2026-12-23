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

describe.skipIf(process.platform === 'win32')('atomicWrite on a folder that refuses chmod', () => {
  const refusal = () => Object.assign(new Error('ENOTSUP'), { code: 'ENOTSUP' });
  const refuseChmod = () => {
    vi.spyOn(fs.promises, 'chmod').mockRejectedValue(refusal());
    vi.spyOn(fs, 'chmodSync').mockImplementation(() => { throw refusal(); });
    const open = fs.promises.open;
    vi.spyOn(fs.promises, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      handle.chmod = () => Promise.reject(refusal());
      return handle;
    });
  };
  const writers = [
    ['flushed', (t: string, mode?: number) => atomicWrite(t, 'new', { fsync: true, mode })],
    ['plain', (t: string, mode?: number) => atomicWrite(t, 'new', { mode })],
    ['synchronous', async (t: string, mode?: number) => atomicWriteSync(t, 'new', { mode })],
  ] as const;

  it.each(writers)('%s write still saves when the mode was only being kept', async (_name, write) => {
    const target = path.join(dir, 'file.txt');
    fs.writeFileSync(target, 'old');
    refuseChmod();
    await write(target);
    expect(fs.readFileSync(target, 'utf8')).toBe('new');
  });

  it.each(writers)('%s write fails when the caller asked for a mode', async (_name, write) => {
    const target = path.join(dir, 'file.txt');
    fs.writeFileSync(target, 'old');
    refuseChmod();
    await expect(write(target, 0o600)).rejects.toThrow('ENOTSUP');
    expect(fs.readFileSync(target, 'utf8')).toBe('old');
    expect(fs.readdirSync(dir)).toEqual(['file.txt']);
  });
});

describe('atomicWriteSync when the rename is briefly refused (Windows)', () => {
  const refusal = () => Object.assign(new Error('in use'), { code: 'EPERM' });

  it('goes through once the file is free again', () => {
    const target = path.join(dir, 'file.json');
    atomicWriteSync(target, 'old');
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw refusal(); }).mockImplementationOnce(() => { throw refusal(); });
    atomicWriteSync(target, 'new');
    expect(fs.readFileSync(target, 'utf8')).toBe('new');
    expect(fs.readdirSync(dir)).toEqual(['file.json']);
  });

  it('a refusal that never clears rethrows, keeps the old file and leaves no temp file', () => {
    const target = path.join(dir, 'file.json');
    atomicWriteSync(target, 'old');
    vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw refusal(); });
    expect(() => atomicWriteSync(target, 'new')).toThrow('in use');
    expect(fs.readFileSync(target, 'utf8')).toBe('old');
    expect(fs.readdirSync(dir)).toEqual(['file.json']);
  });
});
