// Pages on every system: the pieces that differ between Windows, macOS, Linux and a phone, proven here with the system faked.
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonicalize } from '../src/shared/artifacts/canonicalize';
import { interpreterFor, programProblem, type InterpreterHost } from '../src/main/pages/page-interpreter';
import { homeRelative } from '../src/main/pages/pages-store';
import { badSegment, cleanUnderHome, guardContext, isReadDenied, isWriteDenied, listInside, openForRead } from '../src/main/pages/page-file-guard';

const host = (over: Partial<InterpreterHost> = {}): InterpreterHost => ({
  platform: 'linux', find: async (c) => `/usr/bin/${c}`, runs: async () => true, gitBash: () => null, ...over,
});

describe('a page program this computer cannot run says so before it is allowed', () => {
  it('node scripts always run (the app brings its own node)', async () => {
    for (const platform of ['linux', 'darwin', 'win32'] as const) {
      expect(await programProblem('a.mjs', host({ platform, find: async () => null }))).toBeNull();
    }
  });
  it('a kind of file nothing can start', async () => {
    expect(await programProblem('a.exe', host())).toMatch(/\.exe file cannot be run/);
  });
  it('python: missing, and the two placeholders that are not Python (Windows Store, bare Mac)', async () => {
    expect(await programProblem('a.py', host())).toBeNull();
    expect(await programProblem('a.py', host({ find: async () => null }))).toMatch(/Python is not installed/);
    const store = 'C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps\\python.exe';
    expect(await programProblem('a.py', host({ platform: 'win32', find: async () => store, runs: async () => false }))).toMatch(/Python is not installed/);
    expect(await programProblem('a.py', host({ platform: 'win32', find: async () => store }))).toBeNull();
    // A Mac without Apple's developer tools: /usr/bin/python3 only opens an install window. It must not be run to find out.
    const runs = vi.fn(async (cmd: string) => cmd !== 'xcode-select');
    expect(await programProblem('a.py', host({ platform: 'darwin', find: async () => '/usr/bin/python3', runs }))).toMatch(/Python is not installed/);
    expect(runs.mock.calls.map((c) => c[0])).toEqual(['xcode-select']);
  });
  it('a shell script on Windows needs Git Bash, and never the Linux-inside-Windows bash', async () => {
    const win = host({ platform: 'win32', find: async () => 'C:\\Windows\\System32\\bash.exe' });
    expect(await programProblem('a.sh', win)).toMatch(/Git for Windows/);
    expect(await programProblem('a.sh', { ...win, gitBash: () => 'C:/Program Files/Git/bin/bash.exe' })).toBeNull();
    expect(interpreterFor('a.sh', 'win32', () => 'C:/Program Files/Git/bin/bash.exe')?.command).toBe('C:/Program Files/Git/bin/bash.exe');
    expect(interpreterFor('a.sh', 'win32', () => null)).toBeNull();
    expect(interpreterFor('a.sh', 'linux', () => null)?.command).toBe('bash');
    expect(interpreterFor('a.py', 'win32', () => null)?.command).toBe('python');
    expect(interpreterFor('a.py', 'darwin', () => null)?.command).toBe('python3');
  });
});

describe('the folder a page was given is shown under ~ on Windows too', () => {
  afterEach(() => vi.restoreAllMocks());
  it('the saved path has a lower-case drive letter, the home folder an upper-case one', () => {
    vi.spyOn(os, 'homedir').mockReturnValue('C:\\Users\\Me');
    expect(homeRelative('c:/Users/Me/Pictures/Family')).toBe('~/Pictures/Family');
    expect(homeRelative('d:/Photos')).toBe('d:/Photos');
  });
});

// A name written the way a Mac writes accents (e + a combining mark) is a different string from the composed one.
const DECOMPOSED = 'Cafe\u0301.csv';

describe('files with accented names made on a Mac', () => {
  let home = '';
  afterEach(() => { if (home) fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }); home = ''; });
  it('are listed and can be read by a page', async () => {
    home = canonicalize(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yc-nfd-'))), null);
    fs.writeFileSync(path.join(home, DECOMPOSED), 'x');
    const ctx = await guardContext([], home);
    const listed = await listInside(home, [], ctx, 100);
    expect('refused' in listed ? [] : listed.entries.map((e) => e.name)).toEqual([DECOMPOSED]);
    const opened = await openForRead(home, [DECOMPOSED], ctx, true);
    expect('refused' in opened).toBe(false);
    if (!('refused' in opened)) await opened.fh.close();
    expect(badSegment(DECOMPOSED)).toBe(false);
  });
});

describe('on a Mac the two spellings of an accented name are one file, so the guard treats them as one', () => {
  const real = process.platform;
  afterEach(() => { Object.defineProperty(process, 'platform', { value: real }); vi.resetModules(); });
  it('protected folders and home are matched in either spelling', async () => {
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    vi.resetModules();
    const g = await import('../src/main/pages/page-file-guard');
    const home = '/Users/Jose\u0301'.normalize('NFC');
    const ctx = { home, protectedRoots: [`${home}/Caf\u00e9/Pages`] };
    const other = (p: string) => p.normalize('NFD');
    expect(g.isReadDenied(other(`${home}/Caf\u00e9/Pages/x/data.json`), ctx)).toBe(true);
    expect(g.isWriteDenied(other(`${home}/.ssh/authorized_keys`), ctx, 'chosen')).toBe(true);
    expect(g.cleanUnderHome(other(`${home}/Documents/a.txt`), home)).toEqual(['Documents', 'a.txt']);
    expect(g.folderChoiceProblem(other(`${home}/.config/x`), ctx)).toMatch(/hidden|passwords/);
  });
});

it('keeps the plain-path rules', () => {
  expect(cleanUnderHome('/home/me/a/b', '/home/me')).toEqual(['a', 'b']);
  const ctx = { home: '/home/me', protectedRoots: [] };
  expect(isReadDenied('/home/me/a.txt', ctx)).toBe(false);
  expect(isWriteDenied('/home/me/a.txt', ctx, 'chosen')).toBe(false);
});
