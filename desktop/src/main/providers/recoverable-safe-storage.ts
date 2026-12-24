import type { KeychainClient } from './keychain-client';
import { NO_SECURE_STORAGE_MESSAGE } from './keychain-launch';
import { timeSessionSetup } from '../session-setup-timing';

export interface SecretStorage {
  isEncryptionAvailable(): boolean | Promise<boolean>;
  encryptString(value: string): Buffer | Promise<Buffer>;
  decryptString(value: Buffer): string | Promise<string>;
  /** After a "no": a sentence the person can act on, when the reason is known. */
  unavailableReason?(): string | undefined;
}

type NativeStorage = {
  isEncryptionAvailable(): boolean;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
};

/** Linux's cached keychain failure needs a fresh helper process (same safeStorage format).
 *
 * Electron's wallet calls are synchronous and a process's FIRST one waits for KDE's wallet to start (seconds, up to 50 s).
 * So the helper makes it; this process touches the wallet only after the helper got a yes. */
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
  private reason: string | undefined;

  unavailableReason(): string | undefined {
    return this.reason;
  }

  private async nativeIsSafe(): Promise<boolean> {
    if (this.nativeSafe) return true;
    // One shared probe, so concurrent first calls all wait on one helper instead of each starting their own.
    this.probing ??= this.helper().request({ operation: 'available' })
      .then((answer) => { this.reason = undefined; return answer === true; }, (error) => {
        // Only "there is no keyring at all" is worth saying; every other failure stays the general sentence.
        this.reason = error instanceof Error && error.message === NO_SECURE_STORAGE_MESSAGE ? error.message : undefined;
        return false;
      })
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
      // A "no" is for now only: KeychainClient retires that helper, so a later unlock is found.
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
    // Native crypto still runs on this thread; timed so a slow call is attributable.
    return timeSessionSetup('keychain-decrypt', async () => {
      if (await this.nativeIsSafe() && !this.needsHelper()) return this.native.decryptString(value);
      return await this.helper().request({ operation: 'decrypt', value: value.toString('base64') }) as string;
    });
  }
}
