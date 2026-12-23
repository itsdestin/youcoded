// The desktop app's Platform (see platform.ts): besides main.ts, ipc-handlers.ts and the OS-facing
// modules, only this file hands Electron objects to the core.
import fs from 'fs';
import path from 'path';
import { app, BrowserWindow } from 'electron';
import { safeOpenExternal } from './safe-open';
import { getSecretStorage } from './providers/secret-storage';
import type { Platform, AskpassPaths } from './platform';
import type { SecretStorage } from './providers/recoverable-safe-storage';

/** The one resolver for both askpass paths, so they cannot drift apart. SUDO_ASKPASS must be the
 *  `youcoded-askpass` wrapper, never askpass.cjs: the wrapper scrubs the environment first.
 *  Returns null (never throws) when either file is missing; the caller then skips the feature. */
export async function resolveAskpassPaths(): Promise<AskpassPaths | null> {
  const rel = path.join('scripts', 'askpass', 'askpass.cjs');
  try {
    // Inside the try: test doubles for `app` may lack getAppPath/isPackaged.
    const base = app.isPackaged ? path.join(process.resourcesPath, 'app.asar.unpacked', rel) : path.join(app.getAppPath(), rel);
    const helperScriptRealpath = await fs.promises.realpath(base);
    const wrapperRealpath = await fs.promises.realpath(path.join(path.dirname(helperScriptRealpath), 'youcoded-askpass'));
    return { helperScriptRealpath, wrapperRealpath };
  } catch {
    return null;
  }
}

export function createElectronPlatform(): Platform {
  // Forwarded per call so the keychain is resolved on a real read/write, never at startup.
  const secretStorage: SecretStorage = {
    isEncryptionAvailable: () => getSecretStorage().isEncryptionAvailable(),
    encryptString: (value) => getSecretStorage().encryptString(value),
    decryptString: (value) => getSecretStorage().decryptString(value),
    unavailableReason: () => getSecretStorage().unavailableReason?.(),
  };
  return {
    // Addresses can come from server replies; only web addresses open.
    openExternal: async (url) => { await safeOpenExternal(url); },
    secretStorage,
    resolveAskpassPaths,
  };
}

/** Sync-space events to every window; one closing window must not stop the rest. */
export function sendSyncEventToWindows(e: unknown): void {
  for (const w of BrowserWindow.getAllWindows()) {
    try { w.webContents.send('syncspaces:event', e); } catch { /* window closing */ }
  }
}
