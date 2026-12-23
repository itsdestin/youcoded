// A link in a reply can name any path. Opening one that is not a regular file can never finish (a pipe nobody writes to) or never ends
// (`/dev/zero` filled the app's memory), so every read refuses it, and no read goes past its size limit even if the file grows.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
let root = '';
vi.mock('../../src/main/saved-folders', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/main/saved-folders')>(), readFolders: () => [{ path: root }],
}));
import { readArtifactBytes, readArtifactText } from '../../src/main/artifacts/read-service';
import { readFileHead } from '../../src/main/fs-read-head';
import { openRegularFile, readUpTo } from '../../src/main/regular-file';
import { EDIT_MAX_BYTES } from '../../src/shared/artifacts/editable-path-policy';

beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yc-regular-'))); });
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }); });

const refused = { ok: false, error: 'not-a-file' };
describe.skipIf(process.platform === 'win32')('something that is not a regular file', () => {
  it('a named pipe, a link to one and a folder are refused by every reader', async () => {
    execFileSync('mkfifo', [path.join(root, 'pipe.txt')]);
    fs.symlinkSync(path.join(root, 'pipe.txt'), path.join(root, 'link.txt'));
    fs.mkdirSync(path.join(root, 'dir.txt'));
    for (const name of ['pipe.txt', 'link.txt', 'dir.txt']) {
      expect(await readArtifactText(root, name), name).toEqual(refused);
      expect(await readArtifactText(root, name, { full: true, maxBytes: 10 }), name).toEqual(refused);
      expect(await readArtifactBytes(path.join(root, name)), name).toEqual(refused);
      expect(await readFileHead(path.join(root, name)), name).toEqual(refused);
    }
  });

  it('a device is refused without being opened', async () => {
    const open = vi.spyOn(fs.promises, 'open');
    expect(await openRegularFile('/dev/zero')).toBeNull();
    expect(open).not.toHaveBeenCalled();
  });

  it('a file swapped for a pipe between the check and the open is refused on the opened handle, without waiting', async () => {
    const file = path.join(root, 'a.txt');
    fs.writeFileSync(file, 'x');
    const real = fs.promises.stat.bind(fs.promises);
    vi.spyOn(fs.promises, 'stat').mockImplementationOnce(async (p) => {
      const st = await real(p as string);
      fs.unlinkSync(file); execFileSync('mkfifo', [file]);
      return st as never;
    });
    expect(await openRegularFile(file)).toBeNull();
  });
});

describe('the size limit while reading', () => {
  it('readUpTo stops at the limit and says the file was longer', async () => {
    const file = path.join(root, 'a.txt');
    fs.writeFileSync(file, 'abcdef');
    const opened = (await openRegularFile(file))!;
    try {
      expect(await readUpTo(opened.fh, 4)).toEqual({ bytes: Buffer.from('abcd'), more: true });
      expect(await readUpTo(opened.fh, 6)).toEqual({ bytes: Buffer.from('abcdef'), more: false });
    } finally { await opened.fh.close(); }
  });

  it('a file that grows after it was measured is not read past the limit', async () => {
    const file = path.join(root, 'grow.txt');
    fs.writeFileSync(file, 'a'.repeat(EDIT_MAX_BYTES + 5000));
    // The size reported is the old, small one: what a file that is still being written to looks like.
    const proto = Object.getPrototypeOf(await fs.promises.open(file, 'r').then(async (fh) => { await fh.close(); return fh; }));
    const stat = proto.stat;
    vi.spyOn(proto, 'stat').mockImplementation(async function (this: fs.promises.FileHandle) { const st = await stat.call(this); st.size = 3; return st; });
    const text = await readArtifactText(root, 'grow.txt') as { content: string; truncated: boolean };
    expect(text.truncated).toBe(true);
    expect(text.content.length).toBeLessThanOrEqual(EDIT_MAX_BYTES);
    expect(await readArtifactText(root, 'grow.txt', { maxBytes: 100 })).toMatchObject({ ok: false, error: 'too-large', limitBytes: 100 });
    expect(await readArtifactBytes(file, { maxBytes: 100 })).toMatchObject({ ok: false, error: 'too-large', limitBytes: 100 });
  });
});
