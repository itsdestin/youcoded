// Review round on "copy this chat's project to this device": the other device chooses the destination, so every way that choice could reach somewhere that acts on its own, or
// land on top of the person's own work, is pinned here.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { randomBytes } from 'crypto';
import { describe, expect, it } from 'vitest';
import { destinationFor, overlapsProject } from '../../../src/main/mesh/files/fetch-place';
import { CHAT, jobRig } from './fetch-rig';
import { listFiles } from './world';

const last = <T extends { type: string }>(es: T[], t: string): T | undefined => [...es].reverse().find((e) => e.type === t);
const HOME = path.join(os.tmpdir(), 'yc-home-b'); const SRC = '/home/u';
const fallback = (name: string): string => path.join(HOME, 'YouCoded Projects', name);

describe('destinationFor: nothing hidden, nothing that acts on its own', () => {
  it.each(['.ssh/keys', '.config/autostart/app', '.claude/plugins/x', '.local/bin/tool', 'Docs/.hidden/proj'])('a dot-prefixed part (%s) falls back to the projects folder', (rel) => {
    expect(destinationFor(`${SRC}/${rel}`, SRC, HOME, 'proj')).toBe(fallback(path.basename(rel)));
  });
  it.each([
    ['win32', 'Documents/PowerShell'], ['win32', 'documents/windowspowershell/Modules'], ['win32', 'OneDrive - Work/Documents/PowerShell'],
    ['win32', 'AppData/Roaming/thing'], ['win32', 'bin'], ['win32', 'go'], ['win32', 'go/bin'], ['win32', 'Scoop/shims'], ['win32', 'SSH~1'], ['win32', 'Docs/PROJEC~2/x'],
    ['darwin', 'Library/LaunchAgents'], ['darwin', 'library/launchagents/x'], ['darwin', 'Library'], ['darwin', 'Library/Mobile Documents/Thesis'], ['darwin', 'Library/Services'], ['darwin', 'bin'], ['linux', 'bin/tools'],
  ] as const)('on %s, %s runs by itself or is a short name: the projects folder instead', (on, rel) => {
    expect(destinationFor(`${SRC}/${rel}`, SRC, HOME, 'proj', on)).toBe(fallback(path.basename(rel)));
  });
  it.each([
    ['linux', 'Documents/PowerShell'], ['linux', 'Library/LaunchAgents'], ['linux', 'notes~1'], ['darwin', 'Code/Library'],
    ['win32', 'Documents/bins'], ['win32', 'go/src/tool'], ['win32', 'Code/AppData'], ['linux', 'Code/bin'], ['win32', 'a ~ b'],
  ] as const)('on %s, %s is an ordinary place and is kept', (on, rel) => {
    expect(destinationFor(`${SRC}/${rel}`, SRC, HOME, 'proj', on)).toBe(path.join(HOME, ...rel.split('/')));
  });
  it('the final name itself may not start with a dot: the dots are dropped', () => {
    expect(destinationFor(`${SRC}/.stuff`, SRC, HOME, 'proj')).toBe(fallback('stuff'));
    expect(destinationFor('/elsewhere/..hidden', SRC, HOME, 'proj')).toBe(fallback('hidden'));
    expect(destinationFor('/elsewhere/...', SRC, HOME, '.')).toBe(fallback('Project'));
  });
  it('an ordinary path still keeps its place relative to home', () => {
    expect(destinationFor(`${SRC}/Documents/Thesis`, SRC, HOME, 'Thesis')).toBe(path.join(HOME, 'Documents', 'Thesis'));
  });
  it('a backslash alone does not make a path Windows: on Linux it is a letter in a name', () => {
    // as a Windows path this would be home/Docs/My/Thing; it is one odd name, which no platform accepts, so it falls back
    expect(destinationFor(`${SRC}/Docs/My\\Thing`, SRC, HOME, 'proj')).toBe(fallback('proj'));
    expect(destinationFor('C:\\Users\\u\\Docs\\Thesis', 'C:\\Users\\u', HOME, 'Thesis')).toBe(path.join(HOME, 'Docs', 'Thesis'));
    expect(destinationFor('\\\\server\\share\\home\\Thesis', '\\\\server\\share\\home', HOME, 'Thesis')).toBe(path.join(HOME, 'Thesis'));
  });
});

describe('overlapsProject', () => {
  it('inside a synced project, around one, or beside its temp folder', () => {
    const p = ['/h/proj'];
    expect(overlapsProject('/h/proj', p)).toBe(true);
    expect(overlapsProject('/h/proj/sub/new', p)).toBe(true);
    expect(overlapsProject('/h', p)).toBe(true);                    // a synced project lies inside the destination
    expect(overlapsProject('/h/proj2', p)).toBe(false);              // a name that only starts the same
    expect(overlapsProject('/other/new', p)).toBe(false);
  });
});

describe('the job refuses or takes care in each of those cases', () => {
  it('inside-another-project: nothing is written when the destination is inside, or around, a folder already synced here', async () => {
    const r = await jobRig({ homeA: (b) => b }); r.world.write('A', 'a.txt', 'x');
    const dest = path.join(r.homeB, 'A', 'work');
    r.synced.push(path.join(r.homeB, 'A'));                                     // the destination lies inside it
    expect(await r.fetcher.start(CHAT)).toEqual({ ok: false, failure: { reason: 'inside-another-project' } });
    r.synced.length = 0; r.synced.push(path.join(dest, 'deeper'));              // it lies inside the destination
    expect(await r.fetcher.start(CHAT)).toEqual({ ok: false, failure: { reason: 'inside-another-project' } });
    expect(fs.existsSync(path.join(r.homeB, 'A'))).toBe(false);
  }, 30000);

  it('an EMPTY folder that appears at the destination while the copy runs is taken; the copy still arrives whole', async () => {
    const r = await jobRig(); r.world.write('A', 'a.txt', 'x'); fs.writeFileSync(path.join(r.folderA, 'noise.bin'), randomBytes(900_000));
    const dest = path.join(r.homeB, 'YouCoded Projects', 'work');
    r.drop.push((k, _f, _t, b) => { if (k === 'fetch.chunk' && b.index === 1 && !fs.existsSync(dest)) fs.mkdirSync(dest, { recursive: true }); return false; });
    await r.fetcher.start(CHAT); await r.fetcher.idle();
    expect(last(r.events, 'done')).toBeTruthy(); expect(listFiles(dest)).toEqual(['a.txt', 'noise.bin']);
  }, 30000);

  it('a destination that is a FILE, or a link, is never replaced', async () => {
    const r = await jobRig(); r.world.write('A', 'a.txt', 'x');
    const dest = path.join(r.homeB, 'YouCoded Projects', 'work'); fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, 'i am a file');
    expect(await r.fetcher.start(CHAT)).toEqual({ ok: false, failure: { reason: 'destination-exists' } });
    expect(fs.readFileSync(dest, 'utf8')).toBe('i am a file');
    fs.rmSync(dest); const target = path.join(r.homeB, 'elsewhere'); fs.mkdirSync(target); fs.symlinkSync(target, dest);
    expect(await r.fetcher.start(CHAT)).toEqual({ ok: false, failure: { reason: 'destination-exists' } });
    expect(fs.readdirSync(target)).toEqual([]); expect(fs.lstatSync(dest).isSymbolicLink()).toBe(true);
  }, 30000);

  it('a symlinked parent folder (the person linked Documents to another disk): the copy lands through the link, whole, with nothing left beside it', async () => {
    const r = await jobRig({ homeA: (b) => b }); r.world.write('A', 'a.txt', 'x');
    const real = path.join(r.homeB, 'realdisk'); fs.mkdirSync(real); fs.symlinkSync(real, path.join(r.homeB, 'A'));
    await r.fetcher.start(CHAT); await r.fetcher.idle();
    expect(last(r.events, 'done')).toBeTruthy();
    expect(listFiles(path.join(real, 'work'))).toEqual(['a.txt']); expect(fs.readdirSync(real)).toEqual(['work']);   // no temp folder left in the linked place
  }, 30000);

  it('holder-no-space: a holder that cannot write the outgoing copy says so with numbers, and writes nothing', async () => {
    const r = await jobRig({ holderOpts: { freeBytes: async () => 10 } }); r.world.write('A', 'a.txt', 'x');
    await r.fetcher.start(CHAT); await r.fetcher.idle();
    const f = last(r.events, 'failed') as { failure: { reason: string; needBytes: number; freeBytes: number } };
    expect(f.failure.reason).toBe('holder-no-space'); expect(f.failure.freeBytes).toBe(10); expect(f.failure.needBytes).toBeGreaterThan(10);
    const out = r.world.devs.get('A')!.project.outDir;
    expect(fs.existsSync(out) ? fs.readdirSync(out) : []).toEqual([]);
    expect(fs.existsSync(path.join(r.homeB, 'YouCoded Projects'))).toBe(false);
  }, 30000);
});

describe('files that execute', () => {
  it('a project with .claude / .vscode files is copied like any other (the older sync carries them without a hold): the first copy is not refused as held-files', async () => {
    const r = await jobRig(); r.world.write('A', 'a.txt', 'x'); r.world.write('A', '.claude/settings.json', '{}'); r.world.write('A', '.vscode/tasks.json', '{}');
    await r.fetcher.start(CHAT); await r.fetcher.idle();
    expect(last(r.events, 'failed')).toBeUndefined(); expect(last(r.events, 'done')).toBeTruthy();
    expect(r.registered).toHaveLength(1);
    const dest = r.registered[0].folder;
    expect(fs.readFileSync(path.join(dest, '.claude', 'settings.json'), 'utf8')).toBe('{}'); expect(fs.readFileSync(path.join(dest, '.vscode', 'tasks.json'), 'utf8')).toBe('{}');
  }, 30000);
});
