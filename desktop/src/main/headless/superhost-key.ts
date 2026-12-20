// The super-host's key check, run BEFORE the windowless backend boots so a problem is a named exit instead of a quiet app without the Mesh.
//
// RULE (owner, 2026-12-19): a super-host never refuses for want of an OS password keeper. It uses the keeper when one is there and unlocked,
// and otherwise keeps its key in a file only the user's account can open (mesh/superhost-sealer.ts has the order and the reasons). What can
// still stop it, and says so by name: a keeper that sealed the keys earlier and is locked now ('unavailable': it comes back by itself, so the
// start-at-login unit retries), and a key that was lost or a key file that is damaged (never a silent new identity: those exit as "refused on purpose").
import { MeshKeyStoreRefused, safeStorageSealer, type SafeStorageLike } from '../mesh/keystore';
import { chooseSuperHostSealer } from '../mesh/superhost-sealer';

export type KeyGate = { ok: true; store: 'keeper' | 'file' | 'test' } | { ok: false; reason: string; retry: boolean; message: string };

const MESSAGES: Record<string, string> = {
  unavailable: 'The keys on this device are held by the desktop password keeper, which is locked right now. The super-host will start by itself once it is unlocked.',
  'key-lost': 'The key that protects this device was lost. It must be added to your devices again.',
  'wrong-kind': 'The keys here were made by a test build. The super-host will not use them.',
  corrupt: 'The key file on this device is damaged or missing. The super-host will not start. Nothing was changed.',
};

/** `testMode` is the rig's throwaway mode (insecure plaintext keys, never in a release build: config.ts + OFFICIAL_BUILD); it passes, as it does inside the Mesh. */
export async function superHostKeyGate(i: { userData: string; safeStorage: SafeStorageLike; backend: () => string; testMode: boolean }): Promise<KeyGate> {
  if (i.testMode) return { ok: true, store: 'test' };
  try {
    const c = await chooseSuperHostSealer({
      userData: i.userData,
      openKeeper: () => safeStorageSealer({ isEncryptionAvailable: () => i.safeStorage.isEncryptionAvailable(), encryptString: (v) => i.safeStorage.encryptString(v), decryptString: (v) => i.safeStorage.decryptString(v), getSelectedStorageBackend: i.backend }),
    });
    return { ok: true, store: c.store };
  } catch (e) {
    if (e instanceof MeshKeyStoreRefused) return { ok: false, reason: e.code, retry: e.code === 'unavailable', message: MESSAGES[e.code] ?? 'The super-host will not start (the key store was refused).' };
    throw e;
  }
}
