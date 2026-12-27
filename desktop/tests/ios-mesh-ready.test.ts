// The iPhone app and YouCoded Mesh are on separate branches: two Mesh lines that say only "Android" would silently stop
// the Mesh starting on an iPhone. Skipped until the Mesh code is present.
import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

const MAIN = path.resolve(__dirname, '..', 'src', 'main');
const meshPresent = fs.existsSync(path.join(MAIN, 'mesh', 'boot-hook.ts'));

describe.skipIf(!meshPresent)('the Mesh can start on an iPhone', () => {
  it('the phone backend tells the Mesh which phone it is, not always "android"', () => {
    const boot = fs.readFileSync(path.join(MAIN, 'headless', 'headless-boot.ts'), 'utf8');
    // Wanted: `platform: hostOs() ?? 'android'` in the startMeshIfWanted call.
    expect(boot).not.toMatch(/startMeshIfWanted\(\{[^}]*platform: 'android'/);
  });

  it('the phone backend tells the Mesh whether other programs can run at all (git cannot on an iPhone)', () => {
    const boot = fs.readFileSync(path.join(MAIN, 'headless', 'headless-boot.ts'), 'utf8');
    expect(boot).toMatch(/startMeshIfWanted\(\{[^}]*canRunPrograms: canRunPrograms\(\)/);
  });

  it("the iPhone's Keychain counts as a real secret store (the Swift app sends keyStore: 'ios_keychain')", async () => {
    const shim = (await import('../src/main/headless/electron-headless')) as unknown as { holdSecretStoreBackend(w?: string): void; hostSecretStoreBackend(): string };
    shim.holdSecretStoreBackend('ios_keychain');
    expect(shim.hostSecretStoreBackend()).toBe('ios_keychain');
    shim.holdSecretStoreBackend(undefined); // silence still means "unknown", which the Mesh refuses
    expect(shim.hostSecretStoreBackend()).toBe('unknown');
  });
});
