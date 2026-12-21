import type { KeychainClient } from './keychain-client';
import { timeSessionSetup } from '../session-setup-timing';

export interface SecretStorage {
  isEncryptionAvailable(): boolean | Promise<boolean>;
  encryptString(value: string): Buffer | Promise<Buffer>;
  decryptString(value: Buffer): string | Promise<string>;
}

type NativeStorage = {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
};

/** Preserve Electron's normal path; only Linux's cached failure needs a fresh
 * process. The helper still uses safeStorage, not a second encryption format.
 *
 * WHY the helper asks first on Linux (2026-11-28): Electron's wallet calls are synchronous, and the FIRST one in a process waits
 * for KDE's wallet services to start and answer. At login (YouCoded starts with the session) that froze every window 4.5-7.8 s
 * (laptop hitch log, matched to the millisecond with "slow setup stage keychain-available"); on the desktop PC a cold wallet held
 * it 50 s and then answered "unavailable". Pinging the services first (the earlier busctl warm-up) did not help: the wait is in
 * the wallet's own start-up. So the first call is made by the helper process, which may block as long as it likes; this process
 * touches the wallet only after the helper got a yes, by which time the call returns at once (3-4 ms measured). */
export class RecoverableSafeStorage implements SecretStorage {
  constructor(
    private readonly native: NativeStorage,
    private readonly platform: NodeJS.Platform,
    private readonly helper: () => Pick<KeychainClient, 'request' | 'release'>,
  ) {
    // Set here, not as a field initializer: field initializers run before parameter properties are assigned.
    this.nativeSafe = platform !== 'linux';
  }

  /** True once the wallet is known to answer without blocking this process. Always true off Linux. */
  private nativeSafe: boolean;
  private probing: Promise<boolean> | null = null;

  private async nativeIsSafe(): Promise<boolean> {
    if (this.nativeSafe) return true;
    // One shared probe, so concurrent first calls all wait on one helper instead of each starting their own.
    this.probing ??= this.helper().request({ operation: 'available' })
      .then((answer) => answer === true, () => false)
      .finally(() => { this.probing = null; });
    if (await this.probing && !this.nativeSafe) {
      this.nativeSafe = true;
      // The helper was only needed to take the first, slow call; stop it rather than keep a second Electron process alive.
      this.helper().release();
    }
    return this.nativeSafe;
  }

  private needsHelper(): boolean {
    return this.platform === 'linux' && !this.native.isEncryptionAvailable();
  }

  async isEncryptionAvailable(): Promise<boolean> {
    return timeSessionSetup('keychain-available', async () => {
      // A "no" from the helper is the answer for now; the next call asks again in a fresh helper (KeychainClient retires a
      // helper that said no), so a wallet that unlocks later is still found.
      if (!await this.nativeIsSafe()) return false;
      if (!this.needsHelper()) return this.native.isEncryptionAvailable();
      return await this.helper().request({ operation: 'available' }) === true;
    });
  }

  async encryptString(value: string): Promise<Buffer> {
    return timeSessionSetup('keychain-encrypt', async () => {
      if (await this.nativeIsSafe() && !this.needsHelper()) return this.native.encryptString(value);
      const encoded = await this.helper().request({ operation: 'encrypt', value });
      return Buffer.from(encoded as string, 'base64');
    });
  }

  async decryptString(value: Buffer): Promise<string> {
    // WHY: async syntax does not move native crypto off-thread. Attribute a
    // slow keychain call without recording its input/output or changing storage.
    return timeSessionSetup('keychain-decrypt', async () => {
      if (await this.nativeIsSafe() && !this.needsHelper()) return this.native.decryptString(value);
      return await this.helper().request({ operation: 'decrypt', value: value.toString('base64') }) as string;
    });
  }
}
