// The engine's compiled-code cache: on before any app code loads, kept where a reboot does not empty it, and
// switchable off. WHY: launch speed (bootstrap.ts says why and what it measured).
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import * as ts from 'typescript';
import { compileCacheDir, saveCompileCache } from '../src/main/compile-cache-dir';

function runBootstrap(env: Record<string, string>) {
  const source = fs.readFileSync(path.resolve(__dirname, '..', 'src/main/bootstrap.ts'), 'utf8');
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const order: string[] = [];
  const fakeRequire = (id: string) => {
    order.push(id);
    if (id === 'module') return { enableCompileCache: (dir: string) => order.push(`cache:${dir}`) };
    if (id === './compile-cache-dir') return { compileCacheDir: () => '/cache-dir', saveCompileCache: () => order.push('saved') };
    if (id === './single-instance') return { claimInstance: () => true };
    if (id === './test-copy') return { applyTestCopy: () => undefined };
    return {};
  };
  vm.runInNewContext(compiled, { process: { env }, require: fakeRequire });
  return order;
}

describe('compiled-code cache', () => {
  it('is switched on before the app itself loads', () => {
    const order = runBootstrap({});
    expect(order).toContain('cache:/cache-dir');
    expect(order.indexOf('cache:/cache-dir')).toBeLessThan(order.indexOf('./main'));
  });

  it('is saved to disk right after the startup code loads, not left for an exit Electron skips', () => {
    const order = runBootstrap({});
    expect(order.lastIndexOf('saved')).toBeGreaterThan(order.indexOf('./main'));
  });

  it('YOUCODED_COMPILE_CACHE=0 leaves it off and the app still loads', () => {
    const order = runBootstrap({ YOUCODED_COMPILE_CACHE: '0' });
    expect(order.some((o) => o.startsWith('cache:'))).toBe(false);
    expect(order).toContain('./main');
  });

  it('lives in the per-user cache folder each system keeps across reboots, never the temp folder', () => {
    expect(compileCacheDir({}, 'linux', '/home/u')).toBe(path.join('/home/u', '.cache', 'youcoded', 'compile-cache'));
    expect(compileCacheDir({ XDG_CACHE_HOME: '/xdg' }, 'linux', '/home/u')).toBe(path.join('/xdg', 'youcoded', 'compile-cache'));
    expect(compileCacheDir({ LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }, 'win32', 'C:\\Users\\u')).toBe(path.join('C:\\Users\\u\\AppData\\Local', 'YouCoded', 'compile-cache'));
    expect(compileCacheDir({}, 'darwin', '/Users/u')).toBe(path.join('/Users/u', 'Library', 'Caches', 'YouCoded', 'compile-cache'));
  });
});

describe('compiled-code cache on the phone', () => {
  it('the headless (Android) entry switches it on before its first import', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '..', 'src/main/headless/headless-main.ts'), 'utf8');
    expect(src.indexOf('enableCompileCache?.(')).toBeGreaterThan(-1);
    expect(src.indexOf('enableCompileCache?.(')).toBeLessThan(src.indexOf("import './install-electron-shim'"));
  });
});

describe('saving the compiled-code cache', () => {
  it('never throws, whether or not a cache is on', () => {
    expect(() => saveCompileCache()).not.toThrow();
  });
});
