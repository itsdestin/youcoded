// The whole-computer reading the hitch recorder attaches to severe hitches (hitch-system.ts).
import { describe, it, expect } from 'vitest';
import { parsePressure, parseMeminfo, readSystem } from '../src/main/hitch-system';

describe('hitch-system', () => {
  it('parses the kernel pressure line', () => {
    expect(parsePressure('some avg10=10.36 avg60=18.36 avg300=8.99 total=1\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n')).toBe(10.4);
    expect(parsePressure('')).toBeNull();
  });
  it('parses available memory and swap in use', () => {
    expect(parseMeminfo('MemTotal: 32000000 kB\nMemAvailable:    2097152 kB\nSwapTotal: 8388608 kB\nSwapFree: 7340032 kB\n')).toEqual({ availMB: 2048, swapMB: 1024 });
    expect(parseMeminfo('')).toEqual({ availMB: null, swapMB: null });
  });
  it('reads numbers only on Linux, from the files it is given', async () => {
    const files: Record<string, string> = {
      '/proc/meminfo': 'MemAvailable: 1048576 kB\nSwapTotal: 0 kB\nSwapFree: 0 kB\n',
      '/proc/pressure/cpu': 'some avg10=50.00 avg60=1 avg300=1 total=1\n',
      '/proc/pressure/memory': 'some avg10=3.00 avg60=1 avg300=1 total=1\n',
      '/proc/pressure/io': 'some avg10=7.25 avg60=1 avg300=1 total=1\n',
    };
    const s = await readSystem('linux', async (p) => files[p] ?? '');
    expect(s).toMatchObject({ memFreeMB: 1024, swapMB: 0, psi: { cpu: 50, mem: 3, io: 7.3 } });
    expect(typeof s!.load).toBe('number');
    expect(s!.cores).toBeGreaterThan(0);
  });
  it('has no load average on Windows (it would always read 0) and no pressure figures', async () => {
    const s = await readSystem('win32', async () => { throw new Error('no /proc'); });
    expect(s!.load).toBeNull();
    expect(s!.psi).toBeUndefined();
    expect(s!.swapMB).toBeNull();
  });
  it('survives missing pressure files (older kernels)', async () => {
    const s = await readSystem('linux', async () => { throw new Error('ENOENT'); });
    expect(s).not.toBeNull();
    expect(s!.psi).toBeUndefined();
  });
});
