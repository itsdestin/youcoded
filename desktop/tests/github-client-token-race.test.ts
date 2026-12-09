import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createGithubClient } from '../src/main/github-client';

describe('github-client token cache vs in-flight lookup', () => {
  it('a slow lookup that started before setToken does not cache a stale "no token"', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-race-'));
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const execFn = (async () => { await gate; throw new Error('gh: not logged in'); }) as any;
    const c = createGithubClient({ storageDir: dir, execFn });
    const slow = c.getToken(); // no token stored yet, gh is slow
    await c.setToken('gho_new'); // user connects meanwhile
    release();
    await slow;
    expect(await c.getToken()).toEqual({ token: 'gho_new', source: 'app' });
  });

  it('a lookup that started before clearToken does not keep serving the removed token', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-race-'));
    const execFn = (async () => { throw new Error('no gh'); }) as any;
    const c = createGithubClient({ storageDir: dir, execFn });
    await c.setToken('gho_old');
    const inflight = c.getToken();
    c.clearToken();
    await inflight;
    expect(await c.getToken()).toBeNull();
  });
});
