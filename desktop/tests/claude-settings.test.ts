import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { readdirSync, statSync } from 'fs';
import { readStripped, assertPatternMatches } from './helpers/guard-scope';

// The one reader/writer of ~/.claude/settings.json. Everything runs against a temp home: the real file
// is shared with the built app.

const mod = await import('../src/main/claude-settings');
const { readSettings, mutateSettings, getField, setField, settingsPath, __resetSettingsMemo } = mod;

let tmpHome: string;
let origHomedir: typeof os.homedir;

beforeEach(() => {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'youcoded-claude-settings-'));
  origHomedir = os.homedir;
  (os as any).homedir = () => tmpHome;
  __resetSettingsMemo();
});

afterEach(() => {
  (os as any).homedir = origHomedir;
  vi.restoreAllMocks();
  try { fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 3 }); } catch {}
});

function write(content: string) {
  fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
  fs.writeFileSync(settingsPath(), content);
}

describe('readSettings', () => {
  it('reads the file once and serves later reads from the memo until it changes', async () => {
    write(JSON.stringify({ a: 1 }));
    const readSpy = vi.spyOn(fs.promises, 'readFile');
    expect(await readSettings()).toEqual({ a: 1 });
    expect(await readSettings()).toEqual({ a: 1 });
    expect(await readSettings()).toEqual({ a: 1 });
    expect(readSpy).toHaveBeenCalledTimes(1);
    // A change on disk (different size) is seen on the next read.
    write(JSON.stringify({ a: 1, b: 22 }));
    expect(await readSettings()).toEqual({ a: 1, b: 22 });
    expect(readSpy).toHaveBeenCalledTimes(2);
  });

  it('answers {} for a missing file and for one that does not parse', async () => {
    expect(await readSettings()).toEqual({});
    write('{ nope');
    expect(await readSettings()).toEqual({});
    write('[1, 2]');
    expect(await readSettings()).toEqual({});
  });
});

describe('mutateSettings', () => {
  it('merges into a file saved with a byte-order mark instead of calling it corrupt', async () => {
    write('\uFEFF{"env":{"A":"1"}}');
    expect(await readSettings()).toEqual({ env: { A: '1' } });
    const r = await mutateSettings((s) => { s.x = 1; });
    expect(r).toEqual({ written: true });
    expect(JSON.parse(fs.readFileSync(settingsPath(), 'utf8'))).toEqual({ env: { A: '1' }, x: 1 });
  });

  it('creates the file when absent', async () => {
    const r = await mutateSettings((s) => { s.x = 1; });
    expect(r).toEqual({ written: true });
    expect(JSON.parse(fs.readFileSync(settingsPath(), 'utf8'))).toEqual({ x: 1 });
  });

  it('does not write when the mutator changed nothing — even if the file was formatted differently', async () => {
    write('{"x":1,"y":[1,2]}'); // compact, not the pretty form we would write
    const before = fs.statSync(settingsPath()).mtimeMs;
    const r = await mutateSettings((s) => { s.x = 1; });
    expect(r).toEqual({ written: false });
    expect(fs.readFileSync(settingsPath(), 'utf8')).toBe('{"x":1,"y":[1,2]}');
    expect(fs.statSync(settingsPath()).mtimeMs).toBe(before);
  });

  // Windows needs a privilege to make a link, and has no permission bits.
  it.skipIf(process.platform === 'win32')('keeps a linked, private settings file linked and private', async () => {
    const real = path.join(tmpHome, 'dotfiles', 'settings.json');
    fs.mkdirSync(path.dirname(real), { recursive: true });
    fs.writeFileSync(real, '{}', { mode: 0o600 });
    fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
    fs.symlinkSync(real, settingsPath());
    await mutateSettings((s) => { s.x = 1; });
    expect(fs.lstatSync(settingsPath()).isSymbolicLink()).toBe(true);
    expect(statSync(real).mode & 0o777).toBe(0o600);
    expect(JSON.parse(fs.readFileSync(real, 'utf8'))).toEqual({ x: 1 });
  });

  it('writes atomically: the file is replaced whole and no temp file is left behind', async () => {
    write(JSON.stringify({ keep: true }));
    const r = await mutateSettings((s) => { s.added = 'yes'; });
    expect(r.written).toBe(true);
    expect(JSON.parse(fs.readFileSync(settingsPath(), 'utf8'))).toEqual({ keep: true, added: 'yes' });
    const leftovers = fs.readdirSync(path.dirname(settingsPath())).filter((n) => n !== 'settings.json');
    expect(leftovers).toEqual([]);
    // The read memo saw the write.
    expect(await readSettings()).toEqual({ keep: true, added: 'yes' });
  });

  // A corrupt file is moved aside, never lost, and a fresh one written.
  it('backs up a file that does not parse beside itself and writes a fresh one', async () => {
    write('{ "hooks": { broken');
    const r = await mutateSettings((s) => { s.x = 1; });
    expect(r.written).toBe(true);
    expect(r.repaired?.backupPath).toMatch(/settings\.json\.corrupt-\d{4}-\d{2}-\d{2}T[\d-]+Z$/);
    expect(fs.readFileSync(r.repaired!.backupPath, 'utf8')).toBe('{ "hooks": { broken');
    expect(JSON.parse(fs.readFileSync(settingsPath(), 'utf8'))).toEqual({ x: 1 });
  });

  it('puts the replaced file in line for the notice', async () => {
    const { takeSetAsideFile } = await import('../src/main/store-file');
    while (takeSetAsideFile('window')) { /* earlier cases */ }
    write('{ broken');
    const r = await mutateSettings(() => {});
    expect(takeSetAsideFile('window')).toEqual({ file: settingsPath(), copy: r.repaired!.backupPath });
    expect(takeSetAsideFile('window')).toBeNull();
  });

  it('a repaired file is written even when the mutator changes nothing, and is not backed up twice', async () => {
    write('[]'); // valid JSON, not a settings object — corrupt for our purposes
    const first = await mutateSettings(() => {});
    expect(first).toMatchObject({ written: true, repaired: { backupPath: expect.any(String) } });
    expect(fs.readFileSync(first.repaired!.backupPath, 'utf8')).toBe('[]');
    expect(fs.readFileSync(settingsPath(), 'utf8')).toBe('{}');
    const second = await mutateSettings((s) => { s.y = 2; });
    expect(second).toEqual({ written: true });
    const backups = fs.readdirSync(path.dirname(settingsPath())).filter((n) => n.includes('.corrupt-'));
    expect(backups).toHaveLength(1);
  });

  it('a READ of a corrupt file answers {} and leaves the file in place — the next write repairs it', async () => {
    write('{ nope');
    expect(await readSettings()).toEqual({});
    expect(fs.readFileSync(settingsPath(), 'utf8')).toBe('{ nope');
    expect(fs.readdirSync(path.dirname(settingsPath())).filter((n) => n.includes('.corrupt-'))).toEqual([]);
  });

  it('serialises concurrent mutators under the lock so neither update is lost', async () => {
    write(JSON.stringify({ base: true }));
    // WHY freeze Date only: the lock gives up after a 3 s wall-clock wait (LOCK_MAX_WAIT_MS), which a
    // slow CI disk can exceed, refusing a queued mutator. Frozen, this measures serialisation and no stale
    // reads; setTimeout and fs stay real so the mutators still contend.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const results = await Promise.all([
        mutateSettings((s) => { s.first = 1; }),
        mutateSettings((s) => { s.second = 2; }),
        mutateSettings((s) => { s.third = 3; }),
      ]);
      expect(results).toEqual([{ written: true }, { written: true }, { written: true }]);
    } finally {
      vi.useRealTimers();
    }
    expect(JSON.parse(fs.readFileSync(settingsPath(), 'utf8'))).toEqual({ base: true, first: 1, second: 2, third: 3 });
  });

  it('breaks a stale lock left by a crashed process and proceeds', async () => {
    write(JSON.stringify({}));
    const lock = `${settingsPath()}.lock`;
    fs.mkdirSync(lock);
    const old = new Date(Date.now() - 60_000);
    fs.utimesSync(lock, old, old);
    const r = await mutateSettings((s) => { s.after = true; });
    expect(r.written).toBe(true);
    expect(fs.existsSync(lock)).toBe(false);
    expect(JSON.parse(fs.readFileSync(settingsPath(), 'utf8'))).toEqual({ after: true });
  });

  it('releases the lock when the mutator throws, and writes nothing', async () => {
    write(JSON.stringify({ a: 1 }));
    await expect(mutateSettings(() => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(fs.existsSync(`${settingsPath()}.lock`)).toBe(false);
    expect(JSON.parse(fs.readFileSync(settingsPath(), 'utf8'))).toEqual({ a: 1 });
    const r = await mutateSettings((s) => { s.b = 2; });
    expect(r.written).toBe(true);
  });
});

describe('getField / setField', () => {
  it('reads and writes a dot-path field', async () => {
    expect(await getField('permissions.defaultMode')).toBeUndefined();
    expect(await setField('permissions.defaultMode', 'plan')).toBe(true);
    expect(await getField('permissions.defaultMode')).toBe('plan');
    expect(JSON.parse(fs.readFileSync(settingsPath(), 'utf8'))).toEqual({ permissions: { defaultMode: 'plan' } });
  });

  it('deletes the leaf on null and reports true when nothing had to change', async () => {
    await setField('editorMode', 'vim');
    expect(await setField('editorMode', null)).toBe(true);
    expect(await getField('editorMode')).toBeUndefined();
    expect(await setField('editorMode', null)).toBe(true);
  });

  it('walks INTO an array setting instead of clobbering it', async () => {
    write(JSON.stringify({ permissions: { allow: ['Bash(ls)'] } }));
    expect(await setField('permissions.allow.1', 'Bash(pwd)')).toBe(true);
    expect(await getField('permissions.allow')).toEqual(['Bash(ls)', 'Bash(pwd)']);
  });

  it('refuses a prototype-polluting path without touching the file or Object.prototype', async () => {
    write(JSON.stringify({ a: 1 }));
    expect(await setField('__proto__.polluted', true)).toBe(false);
    expect(await setField('constructor.prototype.polluted', true)).toBe(false);
    expect(({} as any).polluted).toBeUndefined();
    expect(fs.readFileSync(settingsPath(), 'utf8')).toBe(JSON.stringify({ a: 1 }));
    await expect(getField('__proto__')).rejects.toThrow();
  });

  it('repairs a corrupt file on the way through, keeping the original beside it', async () => {
    write('{ nope');
    expect(await setField('theme', 'dark')).toBe(true);
    expect(await getField('theme')).toBe('dark');
    const backups = fs.readdirSync(path.dirname(settingsPath())).filter((n) => n.includes('.corrupt-'));
    expect(backups).toHaveLength(1);
    expect(fs.readFileSync(path.join(path.dirname(settingsPath()), backups[0]), 'utf8')).toBe('{ nope');
  });
});

// Source guard: nothing outside claude-settings.ts names the settings file in code (two allowed reads of
// the path for transport). Comments are blanked first (readStripped).
describe('settings.json has one reader and one writer', () => {
  const MAIN = path.join(__dirname, '..', 'src', 'main');
  const ALLOWED: Record<string, string> = {
    'claude-settings.ts': 'the module itself',
    'sync-service.ts': 'copies the file into the sync space by path — never parses or edits it',
    'sync-state.ts': 'checks whether the file exists by path',
    'mesh/files/inbound.ts': 'names `.claude/settings.json` as a path a received project may never write (a refusal list and its sample string) — never reads or parses it',
    'harness/tools/protected-config.ts': 'lists the path so the assistant must ask before changing it — never reads or parses it',
  };
  // WHY the look-behind: only Claude's own file, named exactly "settings.json". Other stores whose
  // names merely end in it (Office's office-editor-settings.json, its yc-settings.json route) are
  // not Claude's settings and have their own readers.
  const PATTERN = /(?<![\w-])settings\.json/;

  function walk(dir: string): string[] {
    const out: string[] = [];
    for (const name of readdirSync(dir)) {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) { if (name !== 'eval') out.push(...walk(full)); }
      else if (name.endsWith('.ts') && !name.includes('.test.')) out.push(full);
    }
    return out;
  }

  it('every code mention of settings.json under src/main is claude-settings.ts or an allowed path-only use', async () => {
    assertPatternMatches(PATTERN, "path.join(os.homedir(), '.claude', 'settings.json')", 'the settings path');
    expect(PATTERN.test("path.join(userData, 'office-editor-settings.json')")).toBe(false);
    const files = walk(MAIN);
    expect(files.length).toBeGreaterThan(100);
    const offenders = files
      .filter((f) => PATTERN.test(readStripped(f)))
      // WHY split('\\').join('/'): ALLOWED keys use forward slashes; on Windows path.relative returns
      // 'harness\tools\protected-config.ts', so the one allowed file in a subfolder failed on Windows CI only.
      .map((f) => path.relative(MAIN, f).split(path.sep).join('/'))
      .filter((rel) => !(rel in ALLOWED));
    expect(offenders, 'route settings.json access through claude-settings.ts').toEqual([]);
  });
});

// A file that is there but cannot be opened must not reach the Preferences screen as "not set".
describe('settings:get on a file that cannot be opened', () => {
  it('fails instead of answering "not set", and other readers still get {}', async () => {
    write(JSON.stringify({ editorMode: 'vim' }));
    vi.spyOn(fs.promises, 'readFile').mockRejectedValue(Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }));
    const { settingsChannels } = await import('../src/main/ipc/settings');
    const get = settingsChannels[0];
    await expect((get.handler as any)({ field: 'editorMode' }, {})).rejects.toThrow(/EACCES/);
    expect(await readSettings()).toEqual({});
  });
});
