// Missing, unreadable and damaged settings files must not be confused: only the first and the
// last may be written over, and the last only after a private copy is kept.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { readStoreFile, takeSetAsideFile } from '../src/main/store-file';
import { NativeHome } from '../src/main/native-home';
import { readFoldersForUpdate, readFolders } from '../src/main/saved-folders';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'store-file-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const copies = (file: string) => fs.readdirSync(path.dirname(file))
  .filter((n) => n.startsWith(`${path.basename(file)}.damaged-`)).map((n) => path.join(path.dirname(file), n));

describe('readStoreFile', () => {
  it('reads a missing file as nothing and throws for one it cannot read', () => {
    expect(readStoreFile(path.join(dir, 'none.json'))).toBeUndefined();
    expect(() => readStoreFile(dir)).toThrow(); // a directory: EISDIR
  });

  it('keeps one private copy per damaged content, and only a few', () => {
    const file = path.join(dir, 's.json');
    for (let i = 0; i < 5; i++) {
      fs.writeFileSync(file, `{broken ${i}`, { mode: 0o644 });
      expect(readStoreFile(file)).toBeUndefined();
      expect(readStoreFile(file)).toBeUndefined();
    }
    expect(copies(file)).toHaveLength(3);
    const kept = copies(file).map((c) => fs.readFileSync(c, 'utf8'));
    expect(kept).toContain('{broken 0'); // the first copy is the one likely to hold the real data
    expect(kept).toContain('{broken 4');
    if (process.platform !== 'win32') expect(fs.statSync(copies(file)[0]).mode & 0o777).toBe(0o600);
  });

  it('reports each damaged file once to the computer and once to phones, whichever asks first', () => {
    const rest = (kind: 'window' | 'remote') => { const out: string[] = []; for (let n = takeSetAsideFile(kind); n; n = takeSetAsideFile(kind)) out.push(n.file); return out; };
    rest('window'); rest('remote');
    const [a, b] = ['a.json', 'b.json'].map((n) => path.join(dir, n));
    for (const f of [a, b]) { fs.writeFileSync(f, '{broken'); readStoreFile(f); readStoreFile(f); }
    expect(rest('remote')).toEqual([a, b]);
    expect(rest('window')).toEqual([a, b]);
    expect(rest('window')).toEqual([]);
  });

  it('refuses JSON of an unknown shape, leaving it alone', () => {
    const file = path.join(dir, 's.json');
    fs.writeFileSync(file, '[1]');
    expect(() => readStoreFile(file)).toThrow();
    expect(copies(file)).toHaveLength(0);
  });
});

describe('stores built on it', () => {
  it('NativeHome reads a wrong-shaped providers file as empty and will not replace it', async () => {
    const home = new NativeHome(dir);
    await home.writeJson('providers.json', { v: 1, providers: [] });
    const file = path.join(dir, '.youcoded', 'providers.json');
    fs.writeFileSync(file, '{"providers":"from a newer app"}');
    expect(home.readJson('providers.json')).toBeNull();
    await expect(home.mutateJson('providers.json', () => ({ v: 1, providers: [] }))).rejects.toThrow();
    expect(fs.readFileSync(file, 'utf8')).toBe('{"providers":"from a newer app"}');
  });

  it('an unreadable folder list shows empty but refuses to be rewritten', () => {
    expect(readFolders(dir)).toEqual([]);
    expect(() => readFoldersForUpdate(dir)).toThrow();
  });
});

describe('Claude Code’s installed-plugins list', () => {
  it('is never rewritten when its version is unknown', async () => {
    const spy = vi.spyOn(os, 'homedir').mockReturnValue(dir);
    vi.resetModules();
    const registry = await import('../src/main/claude-code-registry');
    const file = path.join(dir, '.claude', 'plugins', 'installed_plugins.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{"version":3,"plugins":{}}');
    await expect(registry.registerPluginInstall({ id: 'x', installPath: dir })).rejects.toThrow(/left unchanged/);
    await registry.unregisterPluginInstall('x');
    expect(fs.readFileSync(file, 'utf8')).toBe('{"version":3,"plugins":{}}');
    spy.mockRestore();
  });
});
