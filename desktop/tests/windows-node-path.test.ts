// Windows with an old Node: after the new one is unpacked, PATH is rebuilt from the registry and the old one can end
// up first again. YouCoded's own folder must be moved back to the front, not left where it is.
import { describe, it, expect, vi, afterEach } from 'vitest';

const HOME = vi.hoisted(() => ({ dir: '' }));
vi.mock('os', async (importOriginal) => {
  const real = await importOriginal<typeof import('os')>();
  HOME.dir = `${real.tmpdir()}/yc-node-path-${process.pid}`;
  return { ...real, default: { ...real, homedir: () => HOME.dir }, homedir: () => HOME.dir };
});
vi.mock('../src/main/logger', () => ({ log: vi.fn() }));

import * as fs from 'fs';
import * as path from 'path';
import { applyWindowsUserToolsToEnv } from '../src/main/prerequisite-installer';

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
  vi.unstubAllEnvs();
  fs.rmSync(HOME.dir, { recursive: true, force: true });
});

describe('the Node YouCoded installed wins over an older one', () => {
  it('moves its folder to the front when it is already further down PATH', () => {
    const node = path.join(HOME.dir, '.youcoded', 'node');
    fs.mkdirSync(node, { recursive: true });
    fs.writeFileSync(path.join(node, 'node.exe'), '');
    vi.stubEnv('PATH', `C:\\old-node;${node};C:\\Windows`);
    Object.defineProperty(process, 'platform', { value: 'win32' });

    applyWindowsUserToolsToEnv();

    expect(process.env.PATH).toBe(`${node};C:\\old-node;C:\\Windows`);
  });
});
