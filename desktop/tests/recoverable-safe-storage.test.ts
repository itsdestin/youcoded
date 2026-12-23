import { afterEach, describe, expect, it, vi } from 'vitest';
import { performance } from 'node:perf_hooks';
import { log } from '../src/main/logger';
vi.mock('../src/main/logger', () => ({ log: vi.fn() }));
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); });
import { classifyFailure } from '../src/main/providers/provider-failure';
import { RecoverableSafeStorage } from '../src/main/providers/recoverable-safe-storage';
import * as os from 'node:os';
import { KeychainTransportError } from '../src/main/providers/keychain-client';
import { NoSecureStorageError } from '../src/main/providers/keychain-launch';
import { SecretsStore } from '../src/main/providers/secrets-store';
import { SECRET_STORAGE_UNAVAILABLE_MESSAGE } from '../src/main/providers/secret-storage-errors';

function setup(platform: NodeJS.Platform = 'linux') {
  const native = {
    isEncryptionAvailable: vi.fn(() => true),
    encryptString: vi.fn((value: string) => Buffer.from(`cipher:${value}`)),
    decryptString: vi.fn((value: Buffer) => value.toString().slice(7)),
  };
  const helper = { request: vi.fn(async (_request: unknown): Promise<string | boolean> => true), release: vi.fn() };
  const fallback = vi.fn(() => helper);
  return { native, helper, fallback, storage: new RecoverableSafeStorage(native, platform, fallback) };
}

describe('recoverable safeStorage', () => {
  it('reports slow native keychain work without recording plaintext or ciphertext', async () => {
    const h = setup('darwin');
    vi.spyOn(performance, 'now').mockReturnValueOnce(10).mockReturnValueOnce(27010);
    await expect(h.storage.decryptString(Buffer.from('cipher:private-token'))).resolves.toBe('private-token');
    expect(log).toHaveBeenCalledWith('INFO', 'SessionSetup', 'slow setup stage', {
      stage: 'keychain-decrypt', durationMs: 27000, outcome: 'ok',
    });
    expect(JSON.stringify(vi.mocked(log).mock.calls)).not.toContain('private-token');
    expect(JSON.stringify(vi.mocked(log).mock.calls)).not.toContain('cipher:');
  });
  it.each(['win32', 'darwin'] as const)('uses native safeStorage directly on %s, without starting a helper', async (platform) => {
    const h = setup(platform);
    expect(await h.storage.isEncryptionAvailable()).toBe(true);
    const encrypted = await h.storage.encryptString('private');
    expect(await h.storage.decryptString(encrypted)).toBe('private');
    expect(h.fallback).not.toHaveBeenCalled();
  });

  it('recovers when native Linux availability remains permanently false', async () => {
    const h = setup();
    h.native.isEncryptionAvailable.mockReturnValue(false);
    // first probe: no; second probe: yes, but this process's own answer stays "no", so the helper keeps doing the work
    h.helper.request.mockResolvedValueOnce(false).mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce('existing-token');
    expect(await h.storage.isEncryptionAvailable()).toBe(false);
    expect(h.native.isEncryptionAvailable).not.toHaveBeenCalled();
    expect(await h.storage.isEncryptionAvailable()).toBe(true);
    expect(await h.storage.decryptString(Buffer.from('existing-cipher'))).toBe('existing-token');
    expect(h.helper.request).toHaveBeenLastCalledWith({ operation: 'decrypt', value: Buffer.from('existing-cipher').toString('base64') });
    expect(h.native.decryptString).not.toHaveBeenCalled();
  });

  it('writes helper ciphertext without changing the disk encoding', async () => {
    const h = setup();
    h.native.isEncryptionAvailable.mockReturnValue(false);
    h.helper.request.mockResolvedValue(Buffer.from('v11-cipher').toString('base64'));
    expect(await h.storage.encryptString('private')).toEqual(Buffer.from('v11-cipher'));
    expect(h.helper.request).toHaveBeenCalledWith({ operation: 'encrypt', value: 'private' });
  });

  it.each(['win32', 'darwin'] as const)('does not start a Linux helper on %s', async (platform) => {
    const h = setup(platform);
    h.native.isEncryptionAvailable.mockReturnValue(false);
    expect(await h.storage.isEncryptionAvailable()).toBe(false);
    expect(h.fallback).not.toHaveBeenCalled();
  });
});

// Electron's first wallet call blocks until KDE's wallet answers (seconds to nearly a minute cold), so
// a helper process takes it and this process touches the wallet only after a yes.
describe('the helper takes the first, slow wallet call on Linux', () => {
  it('never touches the native wallet before the helper has answered yes, then uses it directly and stops the helper', async () => {
    const h = setup();
    let answer!: (v: boolean) => void;
    h.helper.request.mockImplementationOnce(() => new Promise((r) => { answer = r; }));
    const first = h.storage.decryptString(Buffer.from('cipher:secret'));
    const second = h.storage.isEncryptionAvailable();
    await Promise.resolve();
    expect(h.native.isEncryptionAvailable).not.toHaveBeenCalled();
    expect(h.native.decryptString).not.toHaveBeenCalled();
    answer(true);
    expect(await first).toBe('secret');
    expect(await second).toBe(true);
    expect(h.helper.request).toHaveBeenCalledTimes(1);          // one shared probe for both first calls
    expect(h.helper.request).toHaveBeenCalledWith({ operation: 'available' });
    expect(h.helper.release).toHaveBeenCalledTimes(1);
    await h.storage.encryptString('again');
    expect(h.helper.request).toHaveBeenCalledTimes(1);          // no probe once the wallet is known to answer
  });

  it('a helper that says no, or fails, leaves the native wallet untouched and is asked again next time', async () => {
    const h = setup();
    h.helper.request.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error('helper died')).mockResolvedValueOnce(true);
    expect(await h.storage.isEncryptionAvailable()).toBe(false);
    expect(await h.storage.isEncryptionAvailable()).toBe(false);
    expect(h.native.isEncryptionAvailable).not.toHaveBeenCalled();
    expect(h.helper.release).not.toHaveBeenCalled();
    expect(await h.storage.isEncryptionAvailable()).toBe(true);
    expect(h.native.isEncryptionAvailable).toHaveBeenCalled();
  });

  it('while the helper says no, encrypting goes through the helper rather than the blocking native call', async () => {
    const h = setup();
    h.helper.request.mockResolvedValueOnce(false).mockResolvedValueOnce(Buffer.from('v11').toString('base64'));
    expect(await h.storage.encryptString('private')).toEqual(Buffer.from('v11'));
    expect(h.native.encryptString).not.toHaveBeenCalled();
    expect(h.native.isEncryptionAvailable).not.toHaveBeenCalled();
  });
});

describe('a Linux computer with no keyring', () => {
  it('says to install one, not to unlock a keychain that does not exist', async () => {
    const h = setup();
    const why = new NoSecureStorageError().message;
    // What KeychainClient rejects with when the helper cannot be started for that reason.
    h.helper.request.mockRejectedValue(new KeychainTransportError(why));
    const store = new SecretsStore(os.tmpdir(), h.storage);
    await expect(store.set('sk-test')).rejects.toThrow(why);
    // Sorted as the keychain, not as an unknown provider failure.
    expect(classifyFailure(await store.set('sk-test').catch((e) => e))).toEqual({ kind: 'account', code: 'keychain' });
    expect(classifyFailure(new KeychainTransportError(why))).toEqual({ kind: 'account', code: 'keychain' });
    // A later answer that names no reason goes back to the general sentence.
    h.helper.request.mockResolvedValue(false);
    await expect(store.assertAvailable()).rejects.toThrow(SECRET_STORAGE_UNAVAILABLE_MESSAGE);
  });
});
