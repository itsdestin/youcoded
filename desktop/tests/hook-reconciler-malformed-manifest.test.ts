import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

let pluginDirsForTest: string[] = [];
vi.mock('../src/main/claude-code-registry', () => ({
  listInstalledPluginDirs: () => pluginDirsForTest,
}));

const { reconcileHooksInto } = await import('../src/main/hook-reconciler');

describe('reconcileHooksInto: malformed plugin manifest', () => {
  let tmpHome: string;
  let origHomedir: typeof os.homedir;
  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'youcoded-hook-bad-'));
    origHomedir = os.homedir;
    (os as any).homedir = () => tmpHome;
  });
  afterEach(() => {
    (os as any).homedir = origHomedir;
    pluginDirsForTest = [];
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it('skips a hook with no command and a non-list event, still reconciling good ones', () => {
    const bad = path.join(tmpHome, 'bad');
    const good = path.join(tmpHome, 'good');
    fs.mkdirSync(path.join(bad, 'hooks'), { recursive: true });
    fs.mkdirSync(path.join(good, 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(bad, 'hooks', 'hooks-manifest.json'), JSON.stringify({
      hooks: { SessionStart: [{ matcher: 'x' }], Stop: 'nope' },
    }));
    fs.writeFileSync(path.join(good, 'hooks', 'hooks-manifest.json'), JSON.stringify({
      hooks: { SessionStart: [{ command: 'bash /x/ok.sh', required: true }] },
    }));
    pluginDirsForTest = [bad, good];
    const settings: any = {};
    expect(() => reconcileHooksInto(settings)).not.toThrow();
    expect(settings.hooks.SessionStart[0].hooks[0].command).toBe('bash /x/ok.sh');
  });
});
