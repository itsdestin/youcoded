// The "this device is the super-host" setting, kept next to mesh-switch.json: read strictly (only `true` counts), never created by reading, written whole-file-atomically.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { readSuperHostSetting, writeSuperHostSetting, SUPER_HOST_FILE } from '../../src/main/mesh/config';
import { tmp } from './helpers';

describe('the super-host setting file', () => {
  it('reads as off when missing, and reading creates nothing', async () => {
    const dir = tmp('sh-setting-');
    expect(await readSuperHostSetting(dir)).toBe(false);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
  it('round-trips, leaves no temporary file behind, and is private to the account', async () => {
    const dir = tmp('sh-setting-');
    await writeSuperHostSetting(dir, true);
    expect(await readSuperHostSetting(dir)).toBe(true);
    expect(fs.readdirSync(dir)).toEqual([SUPER_HOST_FILE]);
    if (process.platform !== 'win32') expect(fs.statSync(path.join(dir, SUPER_HOST_FILE)).mode & 0o077).toBe(0);
    await writeSuperHostSetting(dir, false);
    expect(await readSuperHostSetting(dir)).toBe(false);
  });
  it('anything but a plain true reads as off', async () => {
    const dir = tmp('sh-setting-');
    for (const text of ['{"on":"yes"}', '{"on":1}', '{"on":"true"}', '[]', 'null', 'not json', '']) {
      fs.writeFileSync(path.join(dir, SUPER_HOST_FILE), text);
      expect(await readSuperHostSetting(dir), text).toBe(false);
    }
  });
});
