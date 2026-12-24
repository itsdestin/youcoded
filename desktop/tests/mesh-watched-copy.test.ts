// A watched chat names files by the running device's paths; only paths that have a place inside this device's synced copy may come back.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { placeInCopy } from '../src/main/mesh/files/chat-copy';

let copy = '';
beforeEach(() => { copy = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-copy-')), 'app'); fs.mkdirSync(path.join(copy, 'src'), { recursive: true }); fs.writeFileSync(path.join(copy, 'src', 'a.ts'), 'a'); });
afterEach(() => { fs.rmSync(path.dirname(copy), { recursive: true, force: true, maxRetries: 5 }); });

describe('placeInCopy', () => {
  const run = async (paths: string[]) => Object.fromEntries((await placeInCopy(copy, '/home/them/work/app', paths)).map((f) => [f.path, f.here.slice(copy.length + 1)]));
  it('places the recorded folder, relative names, Windows spellings and files not here yet', async () => {
    expect(await run(['/home/them/work/app/src/a.ts', 'src/a.ts', './src/a.ts', '/home/them/work/app/big/video.mp4'])).toEqual({
      '/home/them/work/app/src/a.ts': 'src/a.ts', 'src/a.ts': 'src/a.ts', './src/a.ts': 'src/a.ts', '/home/them/work/app/big/video.mp4': 'big/video.mp4',
    });
    expect((await placeInCopy(copy, 'C:\\Users\\them\\app', ['C:\\Users\\them\\app\\src\\a.ts'])).map((f) => f.here)).toEqual([`${copy.replace(/\\/g, '/')}/src/a.ts`]);
  });
  it('takes a third place only when that file is really in the copy', async () => {
    expect(await run(['/srv/other/app/src/a.ts', '/srv/other/app/src/nothing.ts'])).toEqual({ '/srv/other/app/src/a.ts': 'src/a.ts' });
  });
  it('drops paths outside the project', async () => {
    expect(await run(['/etc/hosts', '/home/them/.ssh/id_rsa', '../secret', '/home/them/work/app/../x', '/home/them/work/application/y'])).toEqual({});
  });
});
