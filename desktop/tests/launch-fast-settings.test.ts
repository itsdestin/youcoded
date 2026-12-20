// The two settings files that start a chat with Fast mode on or off.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { prepareFastSettings, fastSettingsPath } from '../src/main/launch-fast-settings';

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });
const tmp = (): string => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fastset-')); dirs.push(d); return d; };

describe('the Fast mode launch files', () => {
  it('each says exactly one Claude Code setting, and is rewritten when it was damaged', async () => {
    const d = tmp();
    const on = await prepareFastSettings(d, true); const off = await prepareFastSettings(d, false);
    expect(on).toBe(fastSettingsPath(d, true)); expect(JSON.parse(fs.readFileSync(on, 'utf8'))).toEqual({ fastMode: true });
    expect(JSON.parse(fs.readFileSync(off, 'utf8'))).toEqual({ fastMode: false });
    fs.writeFileSync(on, 'garbage');
    await prepareFastSettings(d, true);
    expect(JSON.parse(fs.readFileSync(on, 'utf8'))).toEqual({ fastMode: true });
  });
});
