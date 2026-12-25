// The phone hands the backend no secrets key while its secure storage will not open.
// Nothing saved may be replaced or written unprotected, and the next start with the key reads it all.
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { holdSecretKey, safeStorage } from '../src/main/headless/electron-headless';
import { SecretsStore } from '../src/main/providers/secrets-store';
import { createGithubClient } from '../src/main/github-client';

const KEY = 'ab'.repeat(32);
const dirs: string[] = [];
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-phone-secrets-')); dirs.push(d); return d; };
afterEach(() => { holdSecretKey(undefined); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

describe('phone secure storage does not open', () => {
  it('leaves saved keys untouched, says what happened, and reads them again once the key is back', async () => {
    const dir = tmp();
    const store = new SecretsStore(dir, safeStorage);
    holdSecretKey(KEY);
    const ref = await store.set('sk-saved');
    const before = fs.readFileSync(path.join(dir, 'native-secrets.json'), 'utf8');

    holdSecretKey(undefined);
    const failure = { errorCode: 'keychain', message: expect.stringContaining('phone’s secure storage did not open') };
    await expect(store.get(ref)).rejects.toMatchObject(failure);
    await expect(store.set('sk-typed-again', ref)).rejects.toMatchObject(failure);
    expect(store.has(ref)).toBe(true);
    expect(fs.readFileSync(path.join(dir, 'native-secrets.json'), 'utf8')).toBe(before);

    holdSecretKey(KEY);
    expect(await store.get(ref)).toBe('sk-saved');
  });

  it('never replaces the saved GitHub sign-in with an unprotected one', async () => {
    const dir = tmp();
    const client = () => createGithubClient({ storageDir: dir, safeStorage, execFn: async () => { throw new Error('no gh'); } });
    holdSecretKey(KEY);
    expect((await client().setToken('gho_saved')).degraded).toBe(false);
    const file = path.join(dir, fs.readdirSync(dir)[0]);
    const before = fs.readFileSync(file, 'utf8');

    holdSecretKey(undefined);
    await expect(client().setToken('gho_new')).rejects.toThrow('phone’s secure storage did not open');
    expect(fs.readFileSync(file, 'utf8')).toBe(before);

    holdSecretKey(KEY);
    expect((await client().getToken())?.token).toBe('gho_saved');
  });
});
