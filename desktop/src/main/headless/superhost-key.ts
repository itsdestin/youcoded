// The super-host's secret-store gate (design 5.10): the box REFUSES to start when the key that seals its identity and set secrets is not held by a real secret store.
// This is the SAME rule the Mesh applies (mesh/keystore.ts safeStorageSealer); the launcher runs it BEFORE booting so a refusal is a named exit instead of a windowless
// app that quietly runs without the Mesh. Nothing here weakens the rule and NOTHING here chooses where the key comes from: that is an open owner decision
// (see the report). Today the key and its declared store arrive on stdin exactly as on the phone (headless-main.ts readSecrets), and on a Linux box nothing
// truthfully declares one, so a real start refuses with 'no-secret-store' until the owner picks a provider.
import { MeshKeyStoreRefused, safeStorageSealer, type SafeStorageLike } from '../mesh/keystore';

export type KeyGate = { ok: true } | { ok: false; reason: string; message: string };

const MESSAGES: Record<string, string> = {
  'no-secret-store': 'This computer has no secret store the super-host may use, so it will not start. Nothing was created.',
  unavailable: 'The secret store is not available right now, so the super-host will not start. Nothing was created.',
  'key-lost': 'The key that protects this device was lost. It must be added to your devices again.',
};

/** `testMode` is the rig's throwaway mode (insecure plaintext keys, never in a release build: config.ts + OFFICIAL_BUILD); it passes the gate, as it does inside the Mesh. */
export function superHostKeyGate(i: { safeStorage: SafeStorageLike; backend: () => string; testMode: boolean }): KeyGate {
  if (i.testMode) return { ok: true };
  try {
    safeStorageSealer({ isEncryptionAvailable: () => i.safeStorage.isEncryptionAvailable(), encryptString: (v) => i.safeStorage.encryptString(v), decryptString: (v) => i.safeStorage.decryptString(v), getSelectedStorageBackend: i.backend });
    return { ok: true };
  } catch (e) {
    if (e instanceof MeshKeyStoreRefused) return { ok: false, reason: e.code, message: MESSAGES[e.code] ?? 'The super-host will not start (the secret store was refused).' };
    throw e;
  }
}
