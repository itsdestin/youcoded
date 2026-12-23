// The only things the core may ask of the host OS. create-runtime.ts must run without Electron (the phone):
// desktop passes electron-platform.ts, tests pass a fake.
import type { SecretStorage } from './providers/recoverable-safe-storage';

export interface AskpassPaths {
  helperScriptRealpath: string;
  wrapperRealpath: string;
}

export interface Platform {
  /** Open a URL in the person's browser (OpenRouter sign-in). */
  openExternal(url: string): Promise<void>;
  /** Encrypt/decrypt API keys with the OS keychain. Electron: safeStorage (+ the Linux
   *  recovery helper). Must be cheap to hold: the keychain is only touched on a real
   *  read/write, never at construction. */
  secretStorage: SecretStorage;
  /** Where the sudo-password helper scripts live (dev tree vs packaged app), or null when
   *  they are genuinely absent. Never throws. */
  resolveAskpassPaths(): Promise<AskpassPaths | null>;
}
