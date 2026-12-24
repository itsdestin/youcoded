// "Install now" for Google Drive: the app downloads a pinned rclone into its own tools folder (no sudo, no
// Homebrew), and runs nothing whose fingerprint does not match. The download is faked; no network.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { PassThrough } from 'stream';
import { EventEmitter } from 'events';
import { createHash } from 'crypto';
import https from 'https';
import fs from 'fs';
import os from 'os';
import path from 'path';
import JSZip from 'jszip';

vi.mock('../src/main/logger', () => ({ log: vi.fn() }));
import { RCLONE_ARCHIVE_SHA256, RCLONE_VERSION, userLocalToolsBinDir } from '../src/main/prerequisite-installer';
import { installRclone } from '../src/main/sync-setup-handlers';

const plat = process.platform === 'darwin' ? 'osx' : 'linux';
const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
const stem = `rclone-v${RCLONE_VERSION}-${plat}-${arch}`;
const realPins = { ...RCLONE_ARCHIVE_SHA256 };
const realHome = process.env.HOME;
const realPath = process.env.PATH;
let home: string;
let urls: string[];

async function serve(): Promise<Buffer> {
  const zip = new JSZip();
  zip.file(`${stem}/rclone`, '#!/bin/sh\necho "rclone v0.0.0-test"\n');
  const bytes = await zip.generateAsync({ type: 'nodebuffer' });
  vi.spyOn(https, 'get').mockImplementation(((url: any, _o: any, cb: any) => {
    urls.push(String(url));
    const req: any = new EventEmitter();
    req.destroy = () => {};
    setImmediate(() => {
      const res: any = new PassThrough();
      res.statusCode = 200;
      res.headers = {};
      cb(res);
      res.end(bytes);
    });
    return req;
  }) as any);
  return bytes;
}

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'rclone-install-'));
  urls = [];
  process.env.HOME = home;
  // Nothing already installed on this computer may answer for it.
  process.env.PATH = ['/usr/bin', '/bin'].join(path.delimiter);
});
afterEach(() => {
  vi.restoreAllMocks();
  Object.assign(RCLONE_ARCHIVE_SHA256, realPins);
  process.env.HOME = realHome;
  process.env.PATH = realPath;
  fs.rmSync(home, { recursive: true, force: true });
});

describe.skipIf(process.platform === 'win32')('installRclone on Mac and Linux', () => {
  it('has a fingerprint for every computer it downloads for', () => {
    for (const p of ['linux', 'osx']) {
      for (const a of ['amd64', 'arm64']) expect(realPins[`rclone-v${RCLONE_VERSION}-${p}-${a}.zip`]).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('puts the pinned download in the app\'s tools folder, ready to run', async () => {
    const bytes = await serve();
    RCLONE_ARCHIVE_SHA256[`${stem}.zip`] = createHash('sha256').update(bytes).digest('hex');
    expect(await installRclone()).toEqual({ success: true });
    expect(urls).toEqual([`https://downloads.rclone.org/v${RCLONE_VERSION}/${stem}.zip`]);
    expect(fs.statSync(path.join(userLocalToolsBinDir(), 'rclone')).mode & 0o111).not.toBe(0);
    expect(process.env.PATH!.split(path.delimiter)[0]).toBe(userLocalToolsBinDir());
  });

  it('installs nothing when the download is not the pinned file, and says so plainly', async () => {
    await serve();
    const r = await installRclone();
    expect(r.success).toBe(false);
    expect(r.error).toBe("The download didn't match the expected file, so nothing was installed.");
    expect(fs.existsSync(path.join(userLocalToolsBinDir(), 'rclone'))).toBe(false);
  });

  it('a failed download reads as one sentence, with the reason kept as details', async () => {
    vi.spyOn(https, 'get').mockImplementation((() => {
      const req: any = new EventEmitter();
      req.destroy = () => {};
      setImmediate(() => req.emit('error', new Error('getaddrinfo ENOTFOUND downloads.rclone.org')));
      return req;
    }) as any);
    const r = await installRclone();
    expect(r.error).toBe("Couldn't install the Google Drive tool.");
    expect(r.details).toContain('ENOTFOUND');
  });
});
