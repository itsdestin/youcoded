// Model folders outside the app's own (card #333): the scan, the in-memory index, "first folder wins",
// and which folders may be added. Real temp folders throughout - the behaviour under test is what a scan
// does to real directories, links and odd names.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  scanModelFolder, ModelFolderIndex, resolveFolders, folderRefusal, driveNameFor, toInstalledRow,
  isServablePath, SCAN_LIMITS, type FolderScan, type ExternalModel,
} from '../src/main/engine/model-folders';
import type { InstalledLocalModel } from '../src/shared/model-manager-types';

let root: string;
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'model-folders-'))); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 }));

const put = (rel: string, bytes = 4) => {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, Buffer.alloc(bytes));
  return p;
};
const ids = (s: FolderScan) => s.models.map((m) => m.id).sort();

describe('scanning an added folder', () => {
  it('finds models in sub-folders, named by filename, and not beyond the depth limit', async () => {
    put('Top-Q4_K_M.gguf'); put('a/b/c/Deep-Q8_0.gguf');
    put('1/2/3/4/5/6/TooDeep-Q8_0.gguf');
    const s = await scanModelFolder(root);
    expect(ids(s)).toEqual(['Deep-Q8_0', 'Top-Q4_K_M']);
    expect(s.truncated).toBe(true);   // it said it stopped, rather than pretending to have seen everything
  });

  it('never lists a link - to a file or to a folder', async () => {
    const real = put('real/Real-Q4_K_M.gguf');
    fs.symlinkSync(real, path.join(root, 'Link-Q4_K_M.gguf'));
    fs.symlinkSync(path.join(root, 'real'), path.join(root, 'linkdir'));
    expect(ids(await scanModelFolder(root))).toEqual(['Real-Q4_K_M']);
  });

  it('never lists a drafter or a vision file as a model, and skips hidden and recycle-bin folders', async () => {
    put('Main-Q4_K_M.gguf');
    for (const n of ['mtp-Main-Q4_K_M.gguf', 'Main-dspark-Q4_K_M.gguf', 'Main-draft-Q8_0.gguf', 'Main-eagle3-Q8_0.gguf', 'mmproj-Main-F16.gguf']) put(n);
    put('.Trash-1000/Gone-Q4_K_M.gguf'); put('$RECYCLE.BIN/Gone2-Q4_K_M.gguf');
    expect(ids(await scanModelFolder(root))).toEqual(['Main-Q4_K_M']);
  });

  it('groups a split set under its first part and reports a short set as incomplete', async () => {
    put('Big-Q8_0-00001-of-00002.gguf', 3); put('Big-Q8_0-00002-of-00002.gguf', 5);
    put('Half-Q8_0-00001-of-00003.gguf');
    const s = await scanModelFolder(root);
    const big = s.models.find((m) => m.id === 'Big-Q8_0-00001-of-00002')!;
    expect(big.complete).toBe(true);
    expect(big.bytesPublished).toBe(8);
    expect(big.files.map((f) => f.name).sort()).toEqual(['Big-Q8_0-00001-of-00002.gguf', 'Big-Q8_0-00002-of-00002.gguf']);
    expect(s.models.find((m) => m.id === 'Half-Q8_0-00001-of-00003')!.complete).toBe(false);
  });

  it("a folder with no models is an ordinary empty result, not an error", async () => {
    put('notes.txt');
    const s = await scanModelFolder(root);
    expect(s.models).toEqual([]);
    expect(s.connected).toBe(true);
  });

  it('does not serve a model whose path would corrupt the settings file (# ; or a line break)', async () => {
    put('ok/Fine-Q4_K_M.gguf'); put('bad#dir/Hash-Q4_K_M.gguf'); put('semi;dir/Semi-Q4_K_M.gguf');
    const s = await scanModelFolder(root);
    expect(ids(s)).toEqual(['Fine-Q4_K_M']);
    expect(s.skippedUnservable).toBe(2);
    expect(isServablePath('/a b/c.gguf')).toBe(true);
    expect(isServablePath('/a/c#.gguf')).toBe(false);
    expect(isServablePath(' /a/c.gguf')).toBe(false);
    expect(isServablePath('rel/c.gguf')).toBe(false);
  });

  it('stops at its entry limit and says so, instead of walking a whole drive', async () => {
    for (let i = 0; i < 6; i++) put(`d${i}/M${i}-Q4_K_M.gguf`);
    const s = await scanModelFolder(root, { ...SCAN_LIMITS, maxDirs: 3 } as unknown as typeof SCAN_LIMITS);
    expect(s.truncated).toBe(true);
    expect(s.models.length).toBeLessThan(6);
  });

  it('a leftover EMPTY mount point (under a mount folder, same device as its parent) is not "connected"; elsewhere an empty folder is just 0 models', async () => {
    const mounts = path.join(root, 'media'); fs.mkdirSync(path.join(mounts, 'USB'), { recursive: true });
    // WHY forward slashes (Windows CI, 2026-12-09): the app compares the folder with its slashes turned forward, so a
    // pattern built from a Windows path (back-slashes) never matched and the folder read as connected.
    const asMountFolder = new RegExp(`^${mounts.replace(/\\/g, '/').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`);
    await expect(scanModelFolder(path.join(mounts, 'USB'), SCAN_LIMITS, asMountFolder)).rejects.toThrow(/empty mount point/);
    put('media/USB/Real-Q4_K_M.gguf');           // a drive with something on it is connected
    expect((await scanModelFolder(path.join(mounts, 'USB'), SCAN_LIMITS, asMountFolder)).models).toHaveLength(1);
    const empty = path.join(root, 'empty'); fs.mkdirSync(empty);
    expect((await scanModelFolder(empty)).models).toEqual([]);
  });
});

describe('an unchanged folder is not read again (round 2, a/b)', () => {
  const listings = () => vi.spyOn(fs.promises, 'readdir');

  it('a rescan reuses folders that did not change and lists only the root again', async () => {
    put('a/One-Q4_K_M.gguf'); put('b/Two-Q4_K_M.gguf');
    const cache = new Map();
    await scanModelFolder(root, SCAN_LIMITS, undefined, cache);
    const spy = listings();
    const again = await scanModelFolder(root, SCAN_LIMITS, undefined, cache);
    expect(ids(again)).toEqual(['One-Q4_K_M', 'Two-Q4_K_M']);
    expect(spy).toHaveBeenCalledTimes(1);             // just the root (the leftover-mount-point check needs it)
    spy.mockRestore();
  });

  it('a file added or removed in a folder is seen at once (the folder time moved)', async () => {
    put('a/One-Q4_K_M.gguf');
    const cache = new Map();
    await scanModelFolder(root, SCAN_LIMITS, undefined, cache);
    // WHY an explicit folder time, not a sleep: the folder's time must differ from the one the first scan cached.
    // A fixed wait guessed how long that takes (and a busy machine outran it); setting the time says it outright.
    const moveFolderTime = (secondsAhead: number) => { const t = new Date(Date.now() + secondsAhead * 1000); fs.utimesSync(path.join(root, 'a'), t, t); };
    put('a/Three-Q4_K_M.gguf'); moveFolderTime(10);
    expect(ids(await scanModelFolder(root, SCAN_LIMITS, undefined, cache))).toEqual(['One-Q4_K_M', 'Three-Q4_K_M']);
    fs.rmSync(path.join(root, 'a', 'One-Q4_K_M.gguf')); moveFolderTime(20);
    expect(ids(await scanModelFolder(root, SCAN_LIMITS, undefined, cache))).toEqual(['Three-Q4_K_M']);
  });

  it('a model file replaced IN PLACE (the folder time does not move) is still caught', async () => {
    const f = put('a/One-Q4_K_M.gguf', 4);
    const cache = new Map();
    await scanModelFolder(root, SCAN_LIMITS, undefined, cache);
    const dirTime = fs.statSync(path.dirname(f)).mtime;
    fs.writeFileSync(f, Buffer.alloc(9));                           // bigger, same name
    fs.utimesSync(path.dirname(f), dirTime, dirTime);               // and the folder looks untouched
    const [m] = (await scanModelFolder(root, SCAN_LIMITS, undefined, cache)).models;
    expect(m.bytesPublished).toBe(9);
    // same size, newer file time
    const old = fs.statSync(f).mtime;
    fs.writeFileSync(f, Buffer.alloc(9)); fs.utimesSync(f, new Date(old.getTime() + 5000), new Date(old.getTime() + 5000));
    fs.utimesSync(path.dirname(f), dirTime, dirTime);
    const spy = listings();
    await scanModelFolder(root, SCAN_LIMITS, undefined, cache);
    expect(spy.mock.calls.length).toBeGreaterThan(1);               // it re-read the folder rather than trusting it
    spy.mockRestore();
  });

  it('a folder where a file could not be looked at is not remembered as clean', async () => {
    put('ok/Fine-Q4_K_M.gguf'); put('flaky/Hidden-Q4_K_M.gguf');
    const cache = new Map();
    const real = fs.promises.stat.bind(fs.promises);
    const spy = vi.spyOn(fs.promises, 'stat').mockImplementation(((p: any, ...r: any[]) =>
      String(p).endsWith('Hidden-Q4_K_M.gguf') ? Promise.reject(new Error('EIO')) : (real as any)(p, ...r)) as any);
    try { await scanModelFolder(root, SCAN_LIMITS, undefined, cache); } finally { spy.mockRestore(); }
    expect(cache.has(path.join(root, 'flaky'))).toBe(false);          // read again next time, not trusted
    expect(cache.has(path.join(root, 'ok'))).toBe(true);
    expect(ids(await scanModelFolder(root, SCAN_LIMITS, undefined, cache))).toEqual(['Fine-Q4_K_M', 'Hidden-Q4_K_M']);
  });

  it('folders that never hold models are not walked', async () => {
    put('real/Fine-Q4_K_M.gguf'); put('node_modules/pkg/X-Q4_K_M.gguf'); put('.git/Y-Q4_K_M.gguf'); put('$RECYCLE.BIN/Z-Q4_K_M.gguf');
    put('System Volume Information/W-Q4_K_M.gguf'); put('lost+found/V-Q4_K_M.gguf'); put('.Trashes/U-Q4_K_M.gguf'); put('.Spotlight-V100/T-Q4_K_M.gguf'); put('.fseventsd/S-Q4_K_M.gguf');
    expect(ids(await scanModelFolder(root))).toEqual(['Fine-Q4_K_M']);
  });
});

describe('a scan that cannot read part of a folder says so (F2)', () => {
  // WHY not on Windows (Windows CI, 2026-12-09): chmod cannot lock a folder there, so the folder stays readable and
  // there is nothing unreadable to report.
  it.skipIf(process.platform === 'win32')('an unreadable sub-folder marks the scan unreliable instead of quietly shrinking', async () => {
    put('ok/Fine-Q4_K_M.gguf'); put('locked/Hidden-Q4_K_M.gguf');
    fs.chmodSync(path.join(root, 'locked'), 0o000);
    try {
      const s = await scanModelFolder(root);
      expect(ids(s)).toEqual(['Fine-Q4_K_M']);
      expect(s.unreliable).toBe(true);
    } finally { fs.chmodSync(path.join(root, 'locked'), 0o755); }
  });
  it('a clean scan is not unreliable', async () => {
    put('Fine-Q4_K_M.gguf');
    expect((await scanModelFolder(root)).unreliable).toBe(false);
  });
});

describe('vision files beside models', () => {
  it('one model in the folder gets the folder\'s vision file, and the file goes with it on delete', async () => {
    put('v/Solo-Q4_K_M.gguf', 10); put('v/mmproj-F16.gguf', 7);
    const [m] = (await scanModelFolder(root)).models;
    expect(m.projectorPath).toBe(path.join(root, 'v', 'mmproj-F16.gguf'));
    expect(m.files.map((f) => f.name).sort()).toEqual(['Solo-Q4_K_M.gguf', 'mmproj-F16.gguf']);
  });

  it('with several models a vision file is matched to its model by NAME', async () => {
    put('Qwen3.5-2B-Q8_0.gguf'); put('Qwen3.5-9B-Q8_0.gguf'); put('Qwen3.5-2B-mmproj-F16.gguf');
    const s = await scanModelFolder(root);
    expect(s.models.find((m) => m.id === 'Qwen3.5-2B-Q8_0')!.projectorPath).toMatch(/Qwen3\.5-2B-mmproj-F16\.gguf$/);
    expect(s.models.find((m) => m.id === 'Qwen3.5-9B-Q8_0')!.projectorPath).toBeNull();
  });

  it('a vision file that names ANOTHER model is not paired with the only model here, nor deleted with it (F6)', async () => {
    put('Solo-Q4_K_M.gguf', 10); put('Gone-Model-9B-mmproj-F16.gguf', 7);
    const [m] = (await scanModelFolder(root)).models;
    expect(m.projectorPath).toBeNull();
    expect(m.files.map((f) => f.name)).toEqual(['Solo-Q4_K_M.gguf']);
  });

  it('a vision file two quants of one model share is NOT in either one\'s delete list', async () => {
    put('X-Q4_K_M.gguf'); put('X-Q8_0.gguf'); put('mmproj-X-F16.gguf');
    const s = await scanModelFolder(root);
    expect(s.models.every((m) => m.projectorPath !== null)).toBe(true);          // both load with vision
    expect(s.models.flatMap((m) => m.files.map((f) => f.name))).not.toContain('mmproj-X-F16.gguf');
  });
});

describe('the in-memory index', () => {
  const found = (id: string): FolderScan => ({ connected: true, truncated: false, skippedUnservable: 0, models: [{ id } as ExternalModel] });

  it('joins a refresh already running and runs once more after it, never two at the same moment', async () => {
    let running = 0, peak = 0, calls = 0;
    const scan = vi.fn(async () => { calls++; running++; peak = Math.max(peak, running); await new Promise((r) => setTimeout(r, 5)); running--; return found('A'); });
    const idx = new ModelFolderIndex({ scan, isDir: async () => true });
    await Promise.all([idx.refresh(['/x']), idx.refresh(['/x']), idx.refresh(['/x'])]);
    expect(peak).toBe(1);
    expect(calls).toBe(2);
    expect(idx.get('/x')!.models[0].id).toBe('A');
  });

  it('keeps what it saw when the drive goes away, and marks it not connected', async () => {
    let here = true;
    const idx = new ModelFolderIndex({ scan: async () => found('A'), isDir: async () => here });
    await idx.refresh(['/x']);
    here = false;
    await idx.refresh(['/x']);
    const g = idx.get('/x')!;
    expect(g.connected).toBe(false);
    expect(g.models.map((m) => m.id)).toEqual(['A']);
  });

  it('a drive that never answers is treated as away after its time limit, and no second scan is stacked on it', async () => {
    let release: (s: FolderScan) => void = () => {};
    const scan = vi.fn(() => new Promise<FolderScan>((r) => { release = r; }));
    const idx = new ModelFolderIndex({ scan, isDir: async () => true, timeoutMs: 10 });
    await idx.refresh(['/x']);
    expect(idx.get('/x')!.connected).toBe(false);
    await idx.refresh(['/x']); await idx.refresh(['/x']);     // sends / opens while it still hangs
    expect(scan).toHaveBeenCalledTimes(1);                       // F1: one stuck scan, never a pile of them
    release(found('Late'));                                     // the drive finally answers
    await vi.waitFor(() => expect(idx.get('/x')!.connected).toBe(true));
    expect(idx.get('/x')!.models.map((m) => m.id)).toEqual(['Late']);   // a fresh look is used, not thrown away
    await idx.refresh(['/x']);
    expect(scan).toHaveBeenCalledTimes(2);                       // and scanning works again afterwards
  });

  it('a scan that failed part-way keeps what was known, instead of shrinking the list (F2)', async () => {
    let n = 0;
    const idx = new ModelFolderIndex({ scan: async () => (n++ === 0 ? found('A') : { ...found('X'), models: [], unreliable: true }), isDir: async () => true });
    await idx.refresh(['/x']);
    await idx.refresh(['/x']);
    const g = idx.get('/x')!;
    expect(g.models.map((m) => m.id)).toEqual(['A']);
    expect(g.unreliable).toBe(true);
  });

  it('a plain reader takes a recent scan or joins the one running - opening Settings is one scan (F4)', async () => {
    let t = 1000;
    const scan = vi.fn(async () => { await new Promise((r) => setTimeout(r, 5)); return found('A'); });
    const idx = new ModelFolderIndex({ scan, isDir: async () => true, now: () => t });
    await Promise.all([idx.refresh(['/x'], { maxAgeMs: 3000 }), idx.refresh(['/x'], { maxAgeMs: 3000 }), idx.refresh(['/x'], { maxAgeMs: 3000 })]);
    expect(scan).toHaveBeenCalledTimes(1);
    t += 1000; await idx.refresh(['/x'], { maxAgeMs: 3000 });
    expect(scan).toHaveBeenCalledTimes(1);                        // still fresh
    t += 5000; await idx.refresh(['/x'], { maxAgeMs: 3000 });
    expect(scan).toHaveBeenCalledTimes(2);                        // stale: asks again
    await idx.refresh(['/x']);                                    // a forced refresh (a download finished) always scans
    expect(scan).toHaveBeenCalledTimes(3);
  });

  it('the cheap root check sees a drive come and go without scanning, and never stacks on a hung one (W-1)', async () => {
    let here = true;
    const scan = vi.fn(async () => found('A'));
    const idx = new ModelFolderIndex({ scan, isDir: async () => here });
    expect(await idx.rootsChanged(['/x'])).toBe(false);          // never scanned: nothing to compare
    await idx.refresh(['/x']);
    expect(await idx.rootsChanged(['/x'])).toBe(false);
    here = false;
    expect(await idx.rootsChanged(['/x'])).toBe(true);
    expect(scan).toHaveBeenCalledTimes(1);                        // only stat'ed the root
    await idx.refresh(['/x']);                                    // away now
    here = true;
    expect(await idx.rootsChanged(['/x'])).toBe(true);            // plugged back in
    let calls = 0;
    const hung = new ModelFolderIndex({ scan: async () => found('B'), isDir: () => { calls++; return calls > 1 ? new Promise<boolean>(() => {}) : Promise.resolve(true); } });
    await hung.refresh(['/y']);
    vi.useFakeTimers();
    const p = hung.rootsChanged(['/y']); await vi.advanceTimersByTimeAsync(2000); await p;
    const p2 = hung.rootsChanged(['/y']); await vi.advanceTimersByTimeAsync(2000); await p2;
    vi.useRealTimers();
    expect(calls).toBe(2);                                        // the second poll did not stat the hung mount again
  });

  it('a folder removed while it is being scanned does not come back', async () => {
    let release: (s: FolderScan) => void = () => {};
    const idx = new ModelFolderIndex({ scan: () => new Promise<FolderScan>((r) => { release = r; }), isDir: async () => true, timeoutMs: 1000 });
    const p = idx.refresh(['/x']);
    await vi.waitFor(() => { /* scan started */ if (!release || typeof release !== 'function') throw new Error('not yet'); });
    idx.drop('/x');
    release(found('A'));
    await p;
    expect(idx.get('/x')).toBeUndefined();
  });
});

describe('first folder wins', () => {
  const row = (id: string): InstalledLocalModel => ({ id, sizeBytes: 1, quant: null, quantDescription: null, parts: 1, status: 'complete', partsPresent: 1, totalSizeBytes: null, repo: null });
  const scan = (...mids: string[]): FolderScan => ({ connected: true, truncated: false, skippedUnservable: 0, models: mids.map((id) => ({ id } as ExternalModel)) });

  it('lists a model once: the app\'s own copy beats an added folder, and an earlier folder beats a later one', () => {
    const state = new Map<string, FolderScan>([['/a', scan('Same', 'OnlyA')], ['/b', scan('Same', 'OnlyB', 'Own')]]);
    const out = resolveFolders(['Own'], [{ path: '/a', name: 'A', seen: [] }, { path: '/b', name: 'B', seen: [] }], { get: (p) => state.get(p) });
    expect(out[0].models.map((m) => m.id)).toEqual(['Same', 'OnlyA']);
    expect(out[1].models.map((m) => m.id)).toEqual(['OnlyB']);
  });

  it('an unplugged folder\'s remembered rows follow the same rule', () => {
    const state = new Map<string, FolderScan>([['/a', scan('Same')], ['/b', { ...scan(), connected: false }]]);
    const out = resolveFolders([], [{ path: '/a', name: 'A', seen: [] }, { path: '/b', name: 'B', seen: [row('Same'), row('Mine')] }], { get: (p) => state.get(p) });
    expect(out[1].connected).toBe(false);
    expect(out[1].away.map((r) => r.id)).toEqual(['Mine']);
  });
});

describe('which folders may be added', () => {
  const own = () => path.join(root, 'own');
  beforeEach(() => { fs.mkdirSync(own()); fs.mkdirSync(path.join(root, 'drive', 'models'), { recursive: true }); });

  it('accepts an ordinary folder', async () => {
    expect(await folderRefusal(path.join(root, 'drive', 'models'), own(), [], '/nonexistent-home')).toBeNull();
  });
  it('refuses the app\'s own folder, one inside it, and one that contains it', async () => {
    fs.mkdirSync(path.join(own(), 'sub'));
    expect(await folderRefusal(own(), own(), [], '/h')).toMatch(/already the app's own/);
    expect(await folderRefusal(path.join(own(), 'sub'), own(), [], '/h')).toMatch(/already the app's own/);
    expect(await folderRefusal(root, own(), [], '/h')).toMatch(/contains the app's own/);
  });
  it('refuses a folder already listed, or overlapping one that is', async () => {
    const a = path.join(root, 'drive');
    expect(await folderRefusal(a, own(), [a], '/h')).toMatch(/already in the list/);
    expect(await folderRefusal(path.join(a, 'models'), own(), [a], '/h')).toMatch(/overlaps/);
  });
  it('refuses a whole drive, the home folder, a file and a folder that is not there', async () => {
    expect(await folderRefusal('/', own(), [], '/h')).toMatch(/whole drive/);
    expect(await folderRefusal(path.join(root, 'drive'), own(), [], path.join(root, 'drive'))).toMatch(/home folder/);
    const f = put('a-file.txt');
    expect(await folderRefusal(f, own(), [], '/h')).toMatch(/not a folder/);
    expect(await folderRefusal(path.join(root, 'nope'), own(), [], '/h')).toMatch(/could not be opened/);
  });
  it('treats two spellings of one folder as one on a case-blind file system', async () => {
    const a = path.join(root, 'drive', 'models');
    expect(await folderRefusal(a.toUpperCase(), own(), [a], '/h', 'darwin')).not.toBeNull();
  });
});

describe('what a folder is called', () => {
  it('uses the drive label from the mount point, else the folder\'s own name', () => {
    expect(driveNameFor('/run/media/destin/SanDisk SSD/ai-models')).toBe('SanDisk SSD');
    expect(driveNameFor('/media/destin/USB DRIVE')).toBe('USB DRIVE');
    expect(driveNameFor('/Volumes/Backup/models')).toBe('Backup');
    expect(driveNameFor('/home/me/Documents/gguf')).toBe('gguf');
    expect(driveNameFor('D:\\')).toBe('Drive D:');
  });
});

describe('the Installed row for a model in an added folder', () => {
  it('carries the folder and the exact file list, and never invents a vision state', async () => {
    put('v/Solo-Q4_K_M.gguf', 10); put('v/mmproj-F16.gguf', 7);
    const [m] = (await scanModelFolder(root)).models;
    const row = toInstalledRow(m, { path: root, name: 'Drive' })!;
    expect(row.folder).toEqual({ path: root, name: 'Drive', connected: true });
    expect(row.files).toEqual(expect.arrayContaining([{ name: 'Solo-Q4_K_M.gguf', sizeBytes: 10 }, { name: 'mmproj-F16.gguf', sizeBytes: 7 }]));
    expect(row.vision).toBe('ready');
    expect(row.status).toBe('complete');
  });
});
