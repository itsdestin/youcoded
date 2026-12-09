import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { GrepTool } from '../src/main/harness/tools/grep';

// WHY: rg exits 2 when one folder is unreadable even though it printed real
// matches; Grep must keep those matches instead of reporting total failure.
describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('Grep with an unreadable folder', () => {
  it('still returns matches found elsewhere', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'grep-eacces-'));
    fs.mkdirSync(path.join(dir, 'ok'));
    fs.writeFileSync(path.join(dir, 'ok', 'a.txt'), 'needle-here\n');
    fs.mkdirSync(path.join(dir, 'locked'));
    fs.chmodSync(path.join(dir, 'locked'), 0o000);
    try {
      const r: any = await GrepTool.execute(
        { pattern: 'needle-here' },
        { sessionId: 't', cwd: dir, signal: new AbortController().signal, readRegistry: new Map(), todos: [] } as any,
      );
      expect(r.isError).toBeFalsy();
      expect(r.text).toContain('ok/a.txt');
    } finally {
      fs.chmodSync(path.join(dir, 'locked'), 0o755);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
