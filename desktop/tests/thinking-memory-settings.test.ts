import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { NativeHome } from '../src/main/native-home';
import { ThinkingMemorySettings } from '../src/main/harness/thinking-memory-settings';

describe('ThinkingMemorySettings ("Remember the model\'s thinking")', () => {
  let root: string; let home: NativeHome; const saved = process.env.YOUCODED_REMEMBER_THINKING;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-think-mem-')); home = new NativeHome(root); delete process.env.YOUCODED_REMEMBER_THINKING; });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); if (saved === undefined) delete process.env.YOUCODED_REMEMBER_THINKING; else process.env.YOUCODED_REMEMBER_THINKING = saved; });

  it('is ON by default and junk in the file does not turn it off', async () => {
    const s = new ThinkingMemorySettings(home);
    expect(s.read()).toBe(true);
    await home.writeJson('config.json', { v: 1, native: { rememberThinking: 'nope' } });
    expect(s.read()).toBe(true);
  });

  it('persists a change, is read live, and leaves sibling settings alone', async () => {
    await home.writeJson('config.json', { v: 1, engine: { backend: 'cpu' }, native: { stepGuard: 30 } });
    const s = new ThinkingMemorySettings(home);
    expect(await s.update(false)).toBe(false);
    expect(s.read()).toBe(false);
    expect(home.readJson('config.json')).toMatchObject({ engine: { backend: 'cpu' }, native: { stepGuard: 30, rememberThinking: false } });
    await s.update(true);
    expect(s.read()).toBe(true);
    expect((home.readJson('config.json') as any).native.rememberThinking).toBeUndefined();
  });

  it('rejects a non-boolean write without changing anything', async () => {
    const s = new ThinkingMemorySettings(home);
    await expect(s.update('yes')).rejects.toThrow(TypeError);
    expect(s.read()).toBe(true);
  });

  it('an environment override wins, for running the same task on and off', async () => {
    const s = new ThinkingMemorySettings(home);
    process.env.YOUCODED_REMEMBER_THINKING = '0';
    expect(s.read()).toBe(false);
    await s.update(true);
    expect(s.read()).toBe(false);
    process.env.YOUCODED_REMEMBER_THINKING = '1';
    await s.update(false);
    expect(s.read()).toBe(true);
  });
});
