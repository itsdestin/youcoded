// The shipped preload is a bundle (scripts/build-preload.mjs). A sandboxed window that requires anything but `electron`
// gets no window.claude at all, so the built file is checked as a window would run it.
import { describe, it, expect } from 'vitest';
import { bootPreload, preloadJs } from './helpers/preload-vm';
import { readSource } from './helpers/guard-scope';
import path from 'node:path';

describe('the built preload', () => {
  it('requires only electron and exposes the bridge', () => {
    expect([...new Set([...preloadJs.matchAll(/\brequire\(([^)]*)\)/g)].map((m) => m[1]))]).toEqual(['"electron"']);
    const { claude } = bootPreload();
    expect(typeof claude.session.create).toBe('function');
    expect(typeof claude.tags.list).toBe('function');
  });

  it('a chat that cannot start is refused with the reason alone, not Electron\'s wrapper around it', async () => {
    const { claude, ipc } = bootPreload();
    (ipc as any).invoke = () => Promise.reject(new Error("Error invoking remote method 'session:create': Error: That folder is no longer there: /gone"));
    await expect(claude.session.create({})).rejects.toHaveProperty('message', 'That folder is no longer there: /gone');
  });

  it('is built after every tsc that produces an app', () => {
    const { scripts } = JSON.parse(readSource(path.join(__dirname, '..', 'package.json')));
    for (const name of ['dev:main', 'build', 'build:main']) {
      expect(scripts[name], name).toMatch(/\btsc( -p tsconfig\.json)? && node scripts\/build-preload\.mjs/);
    }
  });
});
