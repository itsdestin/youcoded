// sweepExpiredLeases(): lease files in userData that nothing else would ever delete.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { sweepExpiredLeases } from '../src/main/conversations/lease-client';

let tmp: string;

beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lease-sweep-')); });
afterEach(() => { try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best-effort */ } });

function writeLease(dir: string, id: string, expiresAt: number): string {
  fs.mkdirSync(dir, { recursive: true });
  const p = path.join(dir, `${id}.json`);
  fs.writeFileSync(p, JSON.stringify({ deviceId: 'dev-A', device: 'laptop-A', expiresAt }));
  return p;
}

describe('sweepExpiredLeases', () => {
  it('deletes expired leases and keeps live ones', () => {
    const dir = path.join(tmp, 'Leases');
    const dead = writeLease(dir, 'old', Date.now() - 60_000);
    const live = writeLease(dir, 'new', Date.now() + 300_000);

    expect(sweepExpiredLeases(dir)).toBe(1);
    expect(fs.existsSync(dead)).toBe(false);
    expect(fs.existsSync(live)).toBe(true);
  });

  it('deletes an unparseable lease file (it can never expire otherwise)', () => {
    // A malformed file is treated as "no lease" by readLeaseFile, so leaving it
    // on disk would leak a file that nothing ever cleans up.
    const dir = path.join(tmp, 'Leases');
    fs.mkdirSync(dir, { recursive: true });
    const bad = path.join(dir, 'broken.json');
    fs.writeFileSync(bad, '{ not json');

    expect(sweepExpiredLeases(dir)).toBe(1);
    expect(fs.existsSync(bad)).toBe(false);
  });

  it('is a no-op on a missing directory and never throws', () => {
    expect(sweepExpiredLeases(path.join(tmp, 'nope'))).toBe(0);
  });

  it('leaves non-lease files alone', () => {
    const dir = path.join(tmp, 'Leases');
    fs.mkdirSync(dir, { recursive: true });
    const readme = path.join(dir, 'README.md');
    fs.writeFileSync(readme, 'not a lease');

    expect(sweepExpiredLeases(dir)).toBe(0);
    expect(fs.existsSync(readme)).toBe(true);
  });
});
