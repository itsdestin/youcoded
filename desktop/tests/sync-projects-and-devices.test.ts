// What a person's synced projects and devices go through: folders under ~/YouCoded, the project list that follows them to
// every device (renames, descriptions, stops), and the "Your devices" list. Real files in a temp folder, no mocks except
// the one locked-file case.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ManagedRoots } from '../src/main/sync-spaces/managed-roots';
import { validateSyncName } from '../src/main/sync-spaces/guards';
import { repoNameForSpace } from '../src/main/sync-spaces/space-manager';
import {
  mergeProjectEntries, readProjectRegistry, PROJECT_REGISTRY_SCHEMA, type ProjectRegistryEntry,
} from '../src/main/sync-spaces/project-registry';
import {
  readDevices, upsertSelf, renameDevice, removeDevice,
  mergeDeviceEntries, foldDeviceEntries, DEVICE_REGISTRY_SCHEMA, type DeviceRecord,
} from '../src/main/sync-spaces/device-registry';

let tmp: string;
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-pd-')); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

describe('project folders and their names', () => {
  it('lists only folders (sorted), refuses bad or duplicate names, and gives every project a stable space id', () => {
    const roots = new ManagedRoots(tmp);
    roots.ensure();
    expect(fs.existsSync(roots.projectsRoot) && fs.existsSync(roots.personalRoot)).toBe(true);
    fs.mkdirSync(path.join(roots.projectsRoot, 'zeta'));
    fs.writeFileSync(path.join(roots.projectsRoot, 'stray.txt'), 'x');
    expect(roots.createProject('my-app')).toEqual({ ok: true, path: path.join(roots.projectsRoot, 'my-app') });
    expect(roots.listProjects().map(p => p.name)).toEqual(['my-app', 'zeta']);

    const dupe = roots.createProject('my-app');
    const reserved = roots.createProject('aux');
    expect(dupe.ok || reserved.ok).toBe(false);
    // Two different refusals, and a refused name never leaves a folder behind.
    expect(dupe).not.toEqual(reserved);
    expect(fs.existsSync(path.join(roots.projectsRoot, 'aux'))).toBe(false);

    const spaces = roots.spaces();
    expect(spaces.map(s => [s.id, s.kind])).toEqual([['personal', 'personal'], ['project:my-app', 'project'], ['project:zeta', 'project']]);
    expect(spaces[0].root).toBe(roots.personalRoot);
  });

  it('names that break on another computer are refused, each for its own reason', () => {
    const ok = ['budget-app', 'My Notes 2026', 'x'.repeat(100)];
    const refused = ['CON', 'aux.txt', 'com1', 'a<b', 'a:b', 'a|b', 'a?b', 'a*b', 'a"b', 'a/b', '', '.', '..', 'name.', 'name ', 'x'.repeat(101)];
    for (const n of ok) expect(validateSyncName(n)).toBeNull();
    for (const n of refused) expect(validateSyncName(n), n).toEqual(expect.any(String));
    // Reserved word, bad character, trailing dot, empty and too long are five different explanations.
    const reasons = ['CON', 'a<b', 'name.', '', 'x'.repeat(101)].map(validateSyncName);
    expect(new Set(reasons).size).toBe(5);
  });

  it('every device derives the same private repo for a folder; look-alike names never share one', () => {
    const repo = (id: string) => repoNameForSpace({ id, kind: id === 'personal' ? 'personal' : 'project', root: '/x' });
    expect(repo('personal')).toBe('youcoded-sync-personal');
    expect(repo('project:My App')).toMatch(/^youcoded-sync-project-my-app-[0-9a-f]{8}$/);
    expect(repo('project:My App')).toBe(repo('project:my app'));     // case-insensitive: same folder on every OS
    expect(repo('project:My App')).not.toBe(repo('project:My-App')); // same slug, different folder: must not cross-sync
    expect(repo('project:###')).toMatch(/^youcoded-sync-project-x-[0-9a-f]{8}$/);
  });
});

describe('the project list that follows you between devices', () => {
  const base: ProjectRegistryEntry = {
    schemaVersion: PROJECT_REGISTRY_SCHEMA, name: 'proj', repoName: 'proj-abc123', displayName: 'proj',
    state: 'active', updatedAt: 0, description: null, descriptionUpdatedAt: 0,
  };

  it('a rename on one device and a description on another both survive, whatever order they arrive in', () => {
    const renamed = { ...base, displayName: 'Renamed', updatedAt: 200 };
    const described = { ...base, description: 'my notes', descriptionUpdatedAt: 300 };
    const m = mergeProjectEntries(renamed, described);
    expect(m).toMatchObject({ displayName: 'Renamed', description: 'my notes' });
    expect(mergeProjectEntries(described, renamed)).toEqual(m);
    // Each field follows its own clock: the newer description wins without touching the name.
    const older = { ...base, description: 'old', descriptionUpdatedAt: 100 };
    const newer = { ...base, description: 'new', descriptionUpdatedAt: 200 };
    expect(mergeProjectEntries(older, newer).description).toBe('new');
    // Stopped beats everything, even a much newer edit from a device that has not heard of the stop.
    const stopped = { ...base, state: 'stopped' as const, updatedAt: 1 };
    expect(mergeProjectEntries(stopped, described).state).toBe('stopped');
    expect(mergeProjectEntries(described, stopped).state).toBe('stopped');
  });

  it('three copies of one project converge on the same record in every order, even on an exact description tie', () => {
    // WHY this shape: a and b tie on the description clock with different text; c has an older description but a name
    // that sorts highest. A merge whose tiebreak could see the other fields would flip with the folder's read order.
    const a = { ...base, displayName: 'Zeta', updatedAt: 300, description: 'from A', descriptionUpdatedAt: 500 };
    const b = { ...base, displayName: 'Alpha', updatedAt: 100, description: 'from B', descriptionUpdatedAt: 500 };
    const c = { ...base, displayName: 'Zzz', updatedAt: 200, description: 'from C', descriptionUpdatedAt: 400 };
    const orders: ProjectRegistryEntry[][] = [[a, b, c], [a, c, b], [b, a, c], [b, c, a], [c, a, b], [c, b, a]];
    const folded = orders.map(o => o.reduce((acc, e) => mergeProjectEntries(acc, e)));
    for (const f of folded) expect(f).toEqual(folded[0]);
    expect(folded[0]).toMatchObject({ description: 'from B', displayName: 'Zeta' });
  });

  it('reads a record an older build wrote (no description) and caps an over-long description', async () => {
    const dir = path.join(tmp, 'ProjectSync');
    fs.mkdirSync(dir, { recursive: true });
    const rec = { schemaVersion: 1, name: 'proj', repoName: 'proj-abc123', displayName: 'Proj', state: 'active', updatedAt: 5 };
    fs.writeFileSync(path.join(dir, 'proj.json'), JSON.stringify(rec));
    expect(await readProjectRegistry(tmp)).toMatchObject([{ displayName: 'Proj', description: null, descriptionUpdatedAt: 0 }]);
    fs.writeFileSync(path.join(dir, 'proj.json'), JSON.stringify({ ...rec, description: 'x'.repeat(500), descriptionUpdatedAt: 9 }));
    expect((await readProjectRegistry(tmp))[0].description).toHaveLength(200);
  });
});

describe('a project record with damaged fields', () => {
  it('every damaged clock reads as zero, a damaged name falls back to the folder name, and a damaged state counts as active', async () => {
    const dir = path.join(tmp, 'ProjectSync');
    fs.mkdirSync(dir, { recursive: true });
    const rec = { schemaVersion: 1, name: 'proj', repoName: 'proj-abc123', displayName: 'Proj', state: 'active', updatedAt: 5, description: 'd', descriptionUpdatedAt: 9 };
    // 1e999 is written as text so it parses to Infinity; JSON cannot carry NaN directly.
    const bad: Array<string | undefined> = ['"7"', 'null', 'true', '1e999', '-1e999', undefined];
    for (const clock of ['updatedAt', 'descriptionUpdatedAt']) {
      for (const shape of bad) {
        const body = JSON.stringify({ ...rec, [clock]: '@@' }).replace('"@@"', shape ?? 'null');
        const text = shape === undefined ? JSON.stringify({ ...rec, [clock]: undefined }) : body;
        fs.writeFileSync(path.join(dir, 'proj.json'), text);
        const [got] = await readProjectRegistry(tmp);
        expect(got[clock as 'updatedAt'], `${clock}=${shape}`).toBe(0);
      }
    }
    fs.writeFileSync(path.join(dir, 'proj.json'), JSON.stringify({ ...rec, displayName: 5, state: 'weird', description: 7 }));
    expect((await readProjectRegistry(tmp))[0]).toMatchObject({ displayName: 'proj', state: 'active', description: null });
  });
});

describe('the "Your devices" list', () => {
  const dir = () => path.join(tmp, 'Devices');
  const write = (file: string, obj: unknown) => {
    fs.mkdirSync(dir(), { recursive: true });
    fs.writeFileSync(path.join(dir(), file), JSON.stringify(obj));
  };
  const E = (over: Partial<DeviceRecord>): DeviceRecord => ({
    schemaVersion: DEVICE_REGISTRY_SCHEMA, id: 'dev-1', name: 'Laptop', platform: 'win32', lastSeen: 1, updatedAt: 1, ...over,
  });
  const first = () => readDevices(tmp)[0];

  it('a device registers itself and keeps a name someone else gave it, while its "last seen" keeps moving', async () => {
    expect(readDevices(tmp)).toEqual([]); // no folder yet
    await upsertSelf(tmp, { id: 'dev-1', name: 'My Laptop', platform: 'win32' });
    expect(first()).toMatchObject({ id: 'dev-1', name: 'My Laptop', platform: 'win32' });
    expect(first().lastSeen).toBeGreaterThan(0);
    await upsertSelf(tmp, { id: 'dev-2', platform: 'darwin' });
    expect(readDevices(tmp).find(d => d.id === 'dev-2')!.name).toBe(os.hostname());

    // A rename made on another device synced here: a bare heartbeat must not undo it or restamp it.
    write('dev-1.json', E({ name: 'Renamed On Phone', lastSeen: 10, updatedAt: 9_999_999_999_999 }));
    await upsertSelf(tmp, { id: 'dev-1', platform: 'win32' });
    expect(first()).toMatchObject({ name: 'Renamed On Phone', updatedAt: 9_999_999_999_999 });
    expect(first().lastSeen).toBeGreaterThan(10);
    // Saying a different name out loud IS a rename.
    write('dev-1.json', E({ name: 'Old', updatedAt: 5 }));
    await upsertSelf(tmp, { id: 'dev-1', name: 'New', platform: 'win32' });
    expect(first().name).toBe('New');
    expect(first().updatedAt).toBeGreaterThan(5);
  });

  it('a phone registers under the name Android hands it; only the leftover "localhost" is replaced, never a chosen name', async () => {
    vi.stubEnv('YOUCODED_DEVICE_NAME', 'Galaxy Z Flip7');
    await upsertSelf(tmp, { id: 'dev-3', platform: 'android' });
    expect(first()).toMatchObject({ name: 'Galaxy Z Flip7', platform: 'android' });

    write('dev-1.json', E({ name: 'localhost', platform: 'linux', updatedAt: 5 }));
    await upsertSelf(tmp, { id: 'dev-1', platform: 'android' });
    expect(readDevices(tmp).find(d => d.id === 'dev-1')).toMatchObject({ name: 'Galaxy Z Flip7', platform: 'android' });
    write('dev-1.json', E({ name: 'My phone', platform: 'android', updatedAt: 5 }));
    await upsertSelf(tmp, { id: 'dev-1', platform: 'android' });
    expect(readDevices(tmp).find(d => d.id === 'dev-1')!.name).toBe('My phone');
  });

  it('renaming keeps the rest of the record, and a same-name or blank rename changes nothing on disk', async () => {
    write('dev-1.json', E({ name: 'Old', platform: 'linux', lastSeen: 42, updatedAt: 5 }));
    await renameDevice(tmp, 'dev-1', 'Fresh');
    expect(first()).toMatchObject({ name: 'Fresh', platform: 'linux', lastSeen: 42 });
    expect(first().updatedAt).toBeGreaterThan(5);

    const file = path.join(dir(), 'dev-1.json');
    const past = new Date(Date.now() - 60_000);
    fs.utimesSync(file, past, past);
    const before = fs.statSync(file).mtimeMs;
    await renameDevice(tmp, 'dev-1', 'Fresh');   // identical: no rewrite, so no sync churn
    await renameDevice(tmp, 'dev-1', '   ');     // blank would vanish on the next read, so it is refused
    expect(fs.statSync(file).mtimeMs).toBe(before);
    expect(first().name).toBe('Fresh');
  });

  it('a rename that arrived as a conflict copy wins, and broken or mislabeled files are skipped', () => {
    write('dev-1.json', E({ name: 'Old Name', lastSeen: 100, updatedAt: 10 }));
    write('dev-1 (from OtherDevice, 2026-07-14).json', E({ name: 'New Name', lastSeen: 50, updatedAt: 20 }));
    write('dev-2.json', E({ id: 'dev-9', name: 'Mislabeled' })); // file name and content disagree
    write('future.json', { schemaVersion: 999, id: 'future', name: 'x', platform: 'p', lastSeen: 1, updatedAt: 1 });
    fs.writeFileSync(path.join(dir(), 'bad.json'), '{ not json');
    const got = readDevices(tmp);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ name: 'New Name', lastSeen: 100 }); // newer name, latest heartbeat
  });

  it('merging copies gives the same device whatever the order, including when the clocks tie', () => {
    const a = E({ name: 'A', platform: 'win32', lastSeen: 10, updatedAt: 7 });
    const b = E({ name: 'B', platform: 'linux', lastSeen: 30, updatedAt: 7 });
    const c = E({ name: 'C', platform: 'darwin', lastSeen: 20, updatedAt: 7 });
    expect(mergeDeviceEntries(a, b)).toEqual(mergeDeviceEntries(b, a));
    const folded = [[a, b, c], [c, b, a], [b, c, a]].map(foldDeviceEntries);
    for (const f of folded) expect(f).toEqual(folded[0]);
    expect(folded[0].lastSeen).toBe(30);
    // The platform travels with the winning name, so the pair never mixes two devices' facts.
    expect(folded[0].platform).toBe({ A: 'win32', B: 'linux', C: 'darwin' }[folded[0].name as 'A']);
    const newer = mergeDeviceEntries(E({ name: 'A', lastSeen: 100, updatedAt: 3 }), E({ name: 'B', lastSeen: 50, updatedAt: 9 }));
    expect(newer).toMatchObject({ name: 'B', lastSeen: 100, updatedAt: 9 });
  });

  it('removing a device takes its conflict copies too (even with parentheses in the name) and nobody else\'s', async () => {
    const copy = (id: string) => `${id} (from Destin's PC (Home), 2026-07-03).json`;
    write('dev-1.json', E({ id: 'dev-1' }));
    write(copy('dev-1'), E({ id: 'dev-1', name: 'Renamed' }));
    write('dev-1 (from Phone).json', E({ id: 'dev-1', name: 'Renamed On Phone' }));
    write('dev-2.json', E({ id: 'dev-2', name: 'Keep Me' }));
    write(copy('dev-2'), E({ id: 'dev-2', name: 'Keep Me Too' }));
    await removeDevice(tmp, 'dev-1');
    expect(fs.readdirSync(dir()).sort()).toEqual([copy('dev-2'), 'dev-2.json']);
    expect(readDevices(tmp).map(d => d.id)).toEqual(['dev-2']);
    await expect(removeDevice(tmp, 'nope')).resolves.toBeUndefined();
    await expect(removeDevice(path.join(tmp, 'nowhere'), 'dev-1')).resolves.toBeUndefined();
    await expect(removeDevice(tmp, '')).rejects.toThrow(); // an empty id must never match the whole folder
    expect(readDevices(tmp)).toHaveLength(1);
  });

  it('a file that will not delete is retried once, then reported instead of claiming the device is gone', async () => {
    write('dev-9.json', {});
    write('dev-9 (from X, 2026-09-20).json', {});
    const realRm = fs.promises.rm;
    let attempts = 0;
    const spy = vi.spyOn(fs.promises, 'rm').mockImplementation(async (p, o) => {
      if (String(p).includes('(from X')) { attempts++; throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' }); }
      return realRm(p, o);
    });
    await expect(removeDevice(tmp, 'dev-9')).rejects.toThrow(/1 file/);
    expect(attempts).toBe(2);
    spy.mockRestore();
    await removeDevice(tmp, 'dev-9'); // once the lock clears, pressing Remove again finishes it
    expect(fs.readdirSync(dir())).toEqual([]);
  });
});
