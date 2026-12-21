// WHY: a session name containing backslashes (Windows path, "\n", "\c") used to be run
// through printf %b and got rewritten; it must print exactly as typed.
import { describe, it, expect } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const STATUSLINE = path.resolve(__dirname, '..', 'hook-scripts', 'statusline.sh');

describe('statusline session name', () => {
  it('prints backslashes in the name literally', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-name-'));
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    const name = 'Fix C:\\new\\tmp path \\c tail';
    const r = spawnSync('bash', [STATUSLINE], {
      input: JSON.stringify({ session_name: name, session_id: 'abc', model: { display_name: 'M' } }),
      env: { ...process.env, HOME: home },
      encoding: 'utf8',
    });
    fs.rmSync(home, { recursive: true, force: true });
    expect(r.stdout.split('\n')[0]).toContain(name);
  });
});
