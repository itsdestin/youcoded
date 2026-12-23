// The saved sign-in: a file that cannot be read right now is left alone, never treated as "signed out for good".
import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createAuthStore } from '../src/main/marketplace-auth-store';

let dir: string;
let file: string;
const saved = JSON.stringify({ 'marketplace.token': 'tok' });
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-store-')); file = path.join(dir, 'marketplace-auth.json'); });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(dir, { recursive: true, force: true }); });

const failReadOnce = () => {
  const real = fs.readFileSync;
  vi.spyOn(fs, 'readFileSync').mockImplementationOnce(() => { throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); })
    .mockImplementation(real as never);
};

describe('saved sign-in on disk', () => {
  it('a read that fails once is tried again, so the person stays signed in', () => {
    fs.writeFileSync(file, saved);
    const store = createAuthStore(dir);
    failReadOnce();
    expect(store.getToken()).toBeNull();
    expect(store.getToken()).toBe('tok');
  });

  it('nothing is written over a file that could not be read', () => {
    fs.writeFileSync(file, saved);
    const store = createAuthStore(dir);
    failReadOnce();
    expect(() => store.setToken('other')).toThrow();
    expect(fs.readFileSync(file, 'utf8')).toBe(saved);
  });

  it('a damaged file is copied aside before anything replaces it', () => {
    fs.writeFileSync(file, '{"marketplace.token": "to');
    const store = createAuthStore(dir);
    expect(store.getToken()).toBeNull();
    store.setToken('new');
    expect(fs.readdirSync(dir).some((n) => n.startsWith('marketplace-auth.json.damaged-'))).toBe(true);
    expect(createAuthStore(dir).getToken()).toBe('new');
  });

  it.skipIf(process.platform === 'win32')('the file stays readable by its owner only', () => {
    createAuthStore(dir).setToken('tok');
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });
});
