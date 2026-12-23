// A picture card may ask for the picture the person attached. That read reaches the app's own paste, upload and
// phone-pick folders and nothing else, and it changes nothing about what an ordinary read may reach.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { readArtifactBytes } from '../../src/main/artifacts/read-service';
import { pasteDir, uploadDir } from '../../src/main/upload-store';

let home: string;
const put = (file: string, body = 'PNG') => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  return file;
};
const attachment = (p: string) => readArtifactBytes(p, { attachment: true });

beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yc-attach-')));
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  vi.stubEnv('YOUCODED_ATTACHMENTS_DIR', '');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(home, { recursive: true, force: true });
});

describe('reading an attached picture', () => {
  it('reads a pasted or uploaded picture', async () => {
    for (const file of [put(path.join(pasteDir(), 'paste-1.png')), put(path.join(uploadDir(), '1-cat.JPG'))]) {
      expect(await attachment(file)).toMatchObject({ ok: true, base64: Buffer.from('PNG').toString('base64') });
    }
  });

  it('reads a picture the phone app picked, which sits one folder down', async () => {
    const root = path.join(home, 'tmp', 'attachments');
    const file = put(path.join(root, '1766', 'dog.png'));
    expect(await attachment(file)).toMatchObject({ ok: false, error: 'not-allowed' }); // no phone app, no such folder
    vi.stubEnv('YOUCODED_ATTACHMENTS_DIR', root);
    expect(await attachment(file)).toMatchObject({ ok: true });
    expect(await attachment(put(path.join(root, '1766', 'deep', 'dog.png')))).toMatchObject({ ok: false });
  });

  it('refuses everything else, whether or not it exists', async () => {
    const elsewhere = put(path.join(home, 'Pictures', 'me.png'));
    const notPicture = put(path.join(uploadDir(), 'secrets.txt'));
    const below = put(path.join(uploadDir(), 'sub', 'a.png'));
    fs.symlinkSync(elsewhere, path.join(uploadDir(), 'link.png'));
    const climbing = `${uploadDir()}/../../../Pictures/me.png`;
    for (const file of [elsewhere, notPicture, below, path.join(uploadDir(), 'link.png'), climbing, path.join(uploadDir(), 'gone.png'), '/etc/passwd']) {
      expect(await attachment(file)).toEqual({ ok: false, error: 'not-allowed' });
    }
  });

  it('leaves an ordinary read as closed to these folders as before', async () => {
    const file = put(path.join(uploadDir(), '1-cat.png'));
    expect(await readArtifactBytes(file)).toMatchObject({ ok: false, error: 'not-allowed' });
  });
});
