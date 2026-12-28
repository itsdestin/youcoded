import { describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vm from 'node:vm';
import ts from 'typescript';
import { keychainLaunchOptions, NoSecureStorageError } from '../src/main/providers/keychain-launch';

const metadata = { packaged: true, appPath: '/app/app.asar', name: 'YouCoded Dev (test)', backend: 'kwallet6', scratch: '/tmp/private-keychain', env: { ELECTRON_RUN_AS_NODE: '1', DISPLAY: ':0', YOUCODED_PROFILE: 'dev' } };

/** The parts of the app the startup file loads; the lock check, the compile cache and the test-build setup are not the app. */
function bootstrapLoads(root: string, helper: boolean, firstCopy: boolean): string[] {
  const source = fs.readFileSync(path.join(root, 'src/main/bootstrap.ts'), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const loaded: string[] = [];
  vm.runInNewContext(compiled, {
    process: { env: helper ? { YOUCODED_KEYCHAIN_HELPER: '1' } : {} },
    require: (name: string) => {
      loaded.push(name);
      if (name === './test-copy') return { applyTestCopy: () => undefined };
      return name === './single-instance' ? { claimInstance: () => firstCopy, quitSecondCopy: () => undefined } : {};
    },
  });
  return loaded.filter((n) => n !== 'module' && n !== './compile-cache-dir' && n !== './single-instance' && n !== './test-copy');
}

describe('keychain helper launch isolation', () => {
  it('pins identity and backend without forwarding node mode', () => {
    const launch = keychainLaunchOptions(metadata);
    expect(launch.args).toContain('--password-store=kwallet6');
    expect(launch.args).toContain('--user-data-dir=/tmp/private-keychain');
    expect(launch.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(launch.env.YOUCODED_KEYCHAIN_NAME).toBe(metadata.name);
    expect(launch.env.DISPLAY).toBe(':0');
    expect(launch.args).not.toContain(metadata.appPath);
  });
  it('uses the absolute app path only for default/dev Electron', () => {
    expect(keychainLaunchOptions({ ...metadata, packaged: false }).args[0]).toBe(metadata.appPath);
  });
  it('maps libsecret spelling and refuses insecure or unknown backends', () => {
    expect(keychainLaunchOptions({ ...metadata, backend: 'gnome_libsecret' }).args).toContain('--password-store=gnome-libsecret');
    for (const backend of ['unknown', 'basic_text', 'basic', '']) {
      // The kind of error, not its words: KeychainClient shows this one to the person as-is.
      expect(() => keychainLaunchOptions({ ...metadata, backend })).toThrow(NoSecureStorageError);
    }
  });

  // The startup file also loads Node's own `module` and the tiny compile-cache helper (no app code, no Electron) before
  // anything else; the invariant is that it loads exactly ONE part of the app — the helper never loads the app.
  it.each([true, false])('bootstrap loads exactly one part of the app (helper=%s)', (helper) => {
    const root = path.resolve(__dirname, '..');
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    expect(pkg.main).toBe('dist/main/bootstrap.js');
    expect(bootstrapLoads(root, helper, true)).toEqual([helper ? './providers/keychain-helper' : './main']);
  });

  // WHY: a second copy that loads main.ts would build servers and save over the running app's files before quitting.
  it('a second copy of the app loads none of it', () => {
    expect(bootstrapLoads(path.resolve(__dirname, '..'), false, false)).toEqual([]);
  });
});
