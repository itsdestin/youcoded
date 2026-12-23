// Antivirus and cloud sync hold a file for a moment on Windows; a rename then fails once and works right after.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, promises as fsPromises } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { appendVersion, renameArtifact } from '../../src/main/artifacts/artifact-store';
import { importFile } from '../../src/main/artifacts/import-file';

let tmp: string, root: string;
const platform = process.platform;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'rename-busy-'));
  root = join(tmp, 'proj');
  mkdirSync(root);
});
afterEach(() => {
  Object.defineProperty(process, 'platform', { value: platform });
  vi.restoreAllMocks();
  rmSync(tmp, { recursive: true, force: true });
});

// Only the user's file is held: the record file's own writes go through.
const holdOnce = (ofName: string) => {
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const real = fsPromises.rename.bind(fsPromises);
  let held = false;
  vi.spyOn(fsPromises, 'rename').mockImplementation(async (from: any, to: any) => {
    if (!held && String(to).endsWith(ofName)) { held = true; throw Object.assign(new Error('busy'), { code: 'EPERM' }); }
    return real(from, to);
  });
};

describe('a file another program briefly holds', () => {
  it('is still renamed', async () => {
    writeFileSync(join(root, 'a.txt'), 'x');
    const { artifactId } = await appendVersion(root, 'p1', 'proj', { path: 'a.txt', kind: 'internal', absolutePath: null, sessionId: 's', type: 'create', author: 'agent' });
    holdOnce('b.txt');
    expect(await renameArtifact(root, artifactId!, 'b')).toMatchObject({ ok: true });
    expect(readFileSync(join(root, 'b.txt'), 'utf8')).toBe('x');
  });

  it('is still imported', async () => {
    writeFileSync(join(tmp, 'in.txt'), 'new');
    holdOnce('in.txt');
    expect(await importFile({ projectRoot: root, sourcePath: join(tmp, 'in.txt'), destDir: root, mode: 'copy', onCollision: 'skip' })).toMatchObject({ ok: true });
    expect(readFileSync(join(root, 'in.txt'), 'utf8')).toBe('new');
  });
});
