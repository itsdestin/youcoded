// "Import a folder": a person picks an existing folder and it is MOVED into ~/YouCoded/Projects so it syncs. Everything
// that remembers the folder by its path (saved folders, the artifact index, the folder's own include list and Claude's
// conversation history) must follow it. Real files in a temp "home"; only the cross-drive rename refusal is faked.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ccProjectSlug } from '../src/main/slug-encoding';
import { upsertProject, listProjects } from '../src/main/artifacts/central-index';
import { canonicalize } from '../src/shared/artifacts/canonicalize';
import { checkImport, countFilesBounded, importProjectFolder } from '../src/main/sync-spaces/import-project';
import { validateSyncName } from '../src/main/sync-spaces/guards';
import { writeFolders as writeSavedFolders, readFolders as readSavedFolders } from '../src/main/saved-folders';
import { readSidecar, writeSidecar } from '../src/main/artifacts/artifact-store';
import { SIDECAR_SCHEMA_VERSION } from '../src/shared/artifacts/types';

let tmp: string;
beforeEach(() => {
  // Canonical: the code realpaths the destination before computing Claude's history folder, and os.tmpdir() is a symlink
  // on macOS / an 8.3 short name on Windows CI, so every derived path must already be canonical.
  tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'yc-import-')));
});
afterEach(() => { vi.restoreAllMocks(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

const put = (rel: string, body = 'x') => {
  fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
  fs.writeFileSync(path.join(tmp, rel), body);
};

describe('counting a folder before importing it', () => {
  it('counts real files, skips junk folders, stops early, treats absurd depth as too big, and lets other work run meanwhile', async () => {
    put('proj/a.txt'); put('proj/src/b.ts'); put('proj/node_modules/x/huge.js');
    expect(await countFilesBounded(path.join(tmp, 'proj'), 100)).toBe(2);

    for (let i = 0; i < 10; i++) put(`many/f${i}.txt`);
    expect(await countFilesBounded(path.join(tmp, 'many'), 3)).toBe(4); // limit + 1: enough to know it is over

    // A 120-deep chain stands in for a junction loop (which isSymbolicLink() misses): the depth cap must say "too big".
    put(`deep/${'d/'.repeat(120)}bottom.txt`);
    expect(await countFilesBounded(path.join(tmp, 'deep'), 100)).toBeGreaterThan(100);

    for (let i = 0; i < 300; i++) put(`wide/d${i}/f.txt`); // enough directories that the walk outlasts one timer tick
    let walkDone = false, timerRanDuringWalk = false;
    setTimeout(() => { timerRanDuringWalk = !walkDone; }, 0);
    expect(await countFilesBounded(path.join(tmp, 'wide'), 1000)).toBe(300);
    walkDone = true;
    expect(timerRanDuringWalk).toBe(true); // a blocking walk would have frozen every window
  });
});

describe('refusing an import before anything moves', () => {
  function ctx(over: Partial<Parameters<typeof checkImport>[0]> = {}) {
    const youcodedRoot = path.join(tmp, 'YouCoded');
    const projectsRoot = path.join(youcodedRoot, 'Projects');
    fs.mkdirSync(projectsRoot, { recursive: true });
    put('mywork/notes.md', 'hi');
    return { sourcePath: path.join(tmp, 'mywork'), name: 'mywork', projectsRoot, youcodedRoot, liveCwds: [] as string[], ...over };
  }

  it('a plain folder passes; every kind of problem is refused with its own reason', async () => {
    expect(await checkImport(ctx())).toBeNull();
    put('file.txt');
    const inside = path.join(ctx().youcodedRoot, 'Personal', 'notes');
    fs.mkdirSync(inside, { recursive: true });
    const c = ctx();
    fs.mkdirSync(path.join(c.projectsRoot, 'dupe'));
    const refusals = {
      missing: await checkImport({ ...c, sourcePath: path.join(tmp, 'ghost') }),
      aFile: await checkImport({ ...c, sourcePath: path.join(tmp, 'file.txt') }),
      insideYouCoded: await checkImport({ ...c, sourcePath: inside }),
      containsYouCoded: await checkImport({ ...c, sourcePath: tmp, name: 'everything' }),
      nameTaken: await checkImport({ ...c, name: 'dupe' }),
      sessionInside: await checkImport({ ...c, liveCwds: [path.join(c.sourcePath, 'sub')] }),
      sessionAtRoot: await checkImport({ ...c, liveCwds: [c.sourcePath] }),
    };
    for (const [why, msg] of Object.entries(refusals)) expect(msg, why).toEqual(expect.any(String));
    // The two "session open" cases are one reason; every other refusal is distinct from all the rest.
    expect(refusals.sessionInside).toBe(refusals.sessionAtRoot);
    expect(new Set(Object.values(refusals)).size).toBe(Object.keys(refusals).length - 1);
    // A bad name is the same explanation the name check itself gives; a session elsewhere is no obstacle.
    expect(await checkImport({ ...c, name: 'bad:name' })).toBe(validateSyncName('bad:name'));
    expect(await checkImport({ ...c, liveCwds: [path.join(tmp, 'elsewhere')] })).toBeNull();
  });

  // Running out of time says nothing about the folder's size.
  it('says the check took too long, not that there are too many files, when a slow drive runs out the clock', async () => {
    const c = ctx();
    let now = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => (now += 60_000));
    const refusal = await checkImport(c);
    expect(refusal).toMatch(/took too long/);
    expect(refusal).not.toMatch(/too many files/);
  });

  it('lets the imported-chats folder be synced, though it sits inside ~/YouCoded', async () => {
    const c = ctx();
    const imported = path.join(c.youcodedRoot, 'Imported chats');
    fs.mkdirSync(path.join(imported, 'ChatGPT'), { recursive: true });
    expect(await checkImport({ ...c, sourcePath: imported, name: 'Imported chats' })).toBeNull();
    expect(await checkImport({ ...c, sourcePath: path.join(imported, 'ChatGPT'), name: 'ChatGPT' })).toMatch(/already inside/);
  });
});

describe('importing a folder', () => {
  // A fake home with a source folder that is remembered everywhere: a saved-folders entry, an artifact-index entry, a
  // sidecar with a manual include, and a Claude transcript folder named after the old path.
  async function setup() {
    const claudeDir = path.join(tmp, '.claude');
    const youcodedRoot = path.join(tmp, 'YouCoded');
    const projectsRoot = path.join(youcodedRoot, 'Projects');
    fs.mkdirSync(projectsRoot, { recursive: true });
    const source = path.join(tmp, 'budget-app');
    put('budget-app/docs/plan.md', 'the plan');
    const foldersFile = path.join(claudeDir, 'youcoded-folders.json');
    fs.mkdirSync(claudeDir, { recursive: true });
    writeSavedFolders([{ path: source, nickname: 'Budget', addedAt: 99 }], foldersFile);
    const entry = (id: string, p: string) => ({
      id, name: path.basename(p), path: canonicalize(p, null), lastIndexed: new Date().toISOString(), lastSession: null,
      contentTypes: ['artifacts'], stats: { artifactCount: 1 },
    }) as never;
    await upsertProject(claudeDir, entry('ULIDBUDGET', source));
    const now = new Date().toISOString();
    await writeSidecar(source, null, {
      $schema: SIDECAR_SCHEMA_VERSION, projectId: 'ULIDBUDGET', name: 'budget-app', createdAt: now, updatedAt: now, artifacts: [],
      manualExcludes: [],
      manualIncludes: [{ path: canonicalize(path.join(source, 'docs', 'plan.md'), null), addedAt: now, addedBy: 'user' }],
    });
    const slugDir = path.join(claudeDir, 'projects', ccProjectSlug(source));
    fs.mkdirSync(slugDir, { recursive: true });
    fs.writeFileSync(path.join(slugDir, 'session1.jsonl'), '{}');
    const dest = path.join(projectsRoot, 'budget-app');
    const opts = { name: 'budget-app', projectsRoot, youcodedRoot, liveCwds: [] as string[], claudeDir };
    return {
      claudeDir, projectsRoot, source, dest, foldersFile, now, entry, opts,
      run: (over: Record<string, unknown> = {}) => importProjectFolder({ ...opts, sourcePath: source, ...over }),
      historyDir: (p: string) => path.join(claudeDir, 'projects', ccProjectSlug(p)),
    };
  }

  it('moves the folder and everything that remembers its path follows, with identity and provenance intact', async () => {
    const s = await setup();
    const result = await s.run();
    expect(result).toEqual({ ok: true, path: s.dest, warnings: [] });
    expect(fs.readFileSync(path.join(s.dest, 'docs', 'plan.md'), 'utf8')).toBe('the plan');
    expect(fs.existsSync(s.source)).toBe(false);

    const folders = readSavedFolders(s.foldersFile);
    expect(folders[0].nickname).toBe('Budget');
    expect(path.resolve(folders[0].path)).toBe(path.resolve(s.dest));
    const projects = await listProjects(s.claudeDir);
    expect(projects).toHaveLength(1);
    expect(projects[0]).toMatchObject({ id: 'ULIDBUDGET', path: canonicalize(s.dest, null) });

    const sidecar = await readSidecar(s.dest);
    expect(sidecar && !('corrupted' in sidecar) && sidecar.manualIncludes[0]).toEqual({
      path: canonicalize(path.join(s.dest, 'docs', 'plan.md'), null), addedAt: s.now, addedBy: 'user',
    });
    expect(fs.existsSync(s.historyDir(s.source))).toBe(false);
    expect(fs.readFileSync(path.join(s.historyDir(s.dest), 'session1.jsonl'), 'utf8')).toBe('{}');
  });

  it('a stale index entry already at the destination is replaced, and conversation history is merged into an existing history folder', async () => {
    const s = await setup();
    await upsertProject(s.claudeDir, s.entry('STALE', s.dest));
    fs.mkdirSync(s.historyDir(s.dest), { recursive: true });
    fs.writeFileSync(path.join(s.historyDir(s.dest), 'existing.jsonl'), '{}');
    expect((await s.run()).ok).toBe(true);
    expect((await listProjects(s.claudeDir)).map(p => p.id)).toEqual(['ULIDBUDGET']);
    expect(fs.existsSync(path.join(s.historyDir(s.dest), 'session1.jsonl'))).toBe(true);
    expect(fs.existsSync(path.join(s.historyDir(s.dest), 'existing.jsonl'))).toBe(true);
  });

  it('a folder the artifact index never heard of still imports cleanly', async () => {
    const s = await setup();
    fs.rmSync(path.join(s.claudeDir, 'youcoded-projects-index.json'));
    expect(await s.run()).toMatchObject({ ok: true, warnings: [] });
    expect(await listProjects(s.claudeDir)).toEqual([]);
  });

  it('a refusal touches nothing; a broken artifact index only adds a warning while the move and other updates still happen', async () => {
    const s = await setup();
    expect((await s.run({ liveCwds: [s.source] })).ok).toBe(false);
    expect(fs.existsSync(path.join(s.source, 'docs', 'plan.md'))).toBe(true);
    expect(fs.existsSync(s.dest)).toBe(false);

    fs.writeFileSync(path.join(s.claudeDir, 'youcoded-projects-index.json'), '{"newer":true}'); // a format it cannot use (merely damaged JSON is started fresh)
    const result = await s.run();
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.warnings).toHaveLength(1);
    expect(fs.existsSync(s.source)).toBe(false);
    expect(fs.existsSync(path.join(s.dest, 'docs', 'plan.md'))).toBe(true);
    expect(fs.existsSync(path.join(s.historyDir(s.dest), 'session1.jsonl'))).toBe(true);
  });

  it('across drives the folder is copied then the original deleted (still a move); a destination claimed meanwhile is never merged into or deleted', async () => {
    const s = await setup();
    // A relative link inside the folder must stay relative after the copy, not point back at the deleted source.
    fs.symlinkSync(path.join('..', 'docs', 'plan.md'), path.join(s.source, 'docs', 'link.md'));
    const realRename = fs.promises.rename;
    const spy = vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => {
      if (String(from) === s.source) throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
      return realRename(from, to);
    });
    expect((await s.run()).ok).toBe(true);
    expect(fs.readFileSync(path.join(s.dest, 'docs', 'plan.md'), 'utf8')).toBe('the plan');
    expect(fs.readlinkSync(path.join(s.dest, 'docs', 'link.md'))).toBe(path.join('..', 'docs', 'plan.md'));
    expect(fs.existsSync(s.source)).toBe(false);

    // Second import, same shape, but another device's copy of the project appears between the check and the move.
    spy.mockRestore();
    const t = await setup2(s);
    const cp = vi.spyOn(fs.promises, 'cp');
    vi.spyOn(fs.promises, 'rename').mockImplementation(async () => {
      fs.mkdirSync(path.join(t.dest2, 'theirs'), { recursive: true });
      throw Object.assign(new Error('cross-device link'), { code: 'EXDEV' });
    });
    const refused = await importProjectFolder({ ...s.opts, name: 'second', sourcePath: t.source2 });
    expect(refused.ok).toBe(false);
    expect(cp).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(t.dest2, 'theirs'))).toBe(true);
    expect(fs.existsSync(path.join(t.source2, 'a.md'))).toBe(true);
  });

  // On Linux and Mac these codes are a permission refusal; closing programs never helps.
  it.each([['linux', 'EACCES', /did not allow/], ['darwin', 'EPERM', /did not allow/], ['linux', 'EBUSY', /Another program/], ['win32', 'EPERM', /Another program/]] as const)(
    'a folder the computer will not let move says why (%s %s)', async (platform, code, words) => {
      const s = await setup();
      const real = process.platform;
      Object.defineProperty(process, 'platform', { value: platform });
      vi.spyOn(fs.promises, 'rename').mockRejectedValueOnce(Object.assign(new Error(code), { code }));
      try {
        expect(await s.run()).toMatchObject({ ok: false, error: expect.stringMatching(words) });
      } finally {
        Object.defineProperty(process, 'platform', { value: real });
      }
    });

  // Claude names its history folder after the folder's REAL path, so a source reached through a symlinked parent must
  // still have its history found and moved.
  it.skipIf(process.platform === 'win32')('conversation history follows a folder that was reached through a symlinked parent', async () => {
    const claudeDir = path.join(tmp, '.claude');
    const projectsRoot = path.join(tmp, 'YouCoded', 'Projects');
    fs.mkdirSync(projectsRoot, { recursive: true });
    const realParent = path.join(tmp, 'realdocs');
    fs.mkdirSync(path.join(realParent, 'proj'), { recursive: true });
    fs.writeFileSync(path.join(realParent, 'proj', 'a.txt'), 'x');
    const linkParent = path.join(tmp, 'linkdocs');
    fs.symlinkSync(realParent, linkParent);
    const slugDir = path.join(claudeDir, 'projects', ccProjectSlug(path.join(realParent, 'proj')));
    fs.mkdirSync(slugDir, { recursive: true });
    fs.writeFileSync(path.join(slugDir, 's.jsonl'), '{}');
    const result = await importProjectFolder({
      sourcePath: path.join(linkParent, 'proj'), name: 'proj',
      projectsRoot, youcodedRoot: path.join(tmp, 'YouCoded'), liveCwds: [], claudeDir,
    });
    expect(result.ok).toBe(true);
    const dest = path.join(projectsRoot, 'proj');
    expect(fs.existsSync(slugDir)).toBe(false);
    expect(fs.readFileSync(path.join(claudeDir, 'projects', ccProjectSlug(fs.realpathSync.native(dest)), 's.jsonl'), 'utf8')).toBe('{}');
  });

  it('two overlapping imports to the same name: exactly one moves and the other is refused untouched', async () => {
    const s = await setup();
    const other = path.join(tmp, 'other-budget');
    fs.mkdirSync(other); // empty: on Linux/macOS a rename would silently replace an empty destination folder
    const [a, b] = await Promise.all([s.run(), s.run({ sourcePath: other })]);
    expect([a.ok, b.ok]).toEqual([true, false]); // the first to start wins
    expect(fs.existsSync(other)).toBe(true);
    expect(fs.readFileSync(path.join(s.dest, 'docs', 'plan.md'), 'utf8')).toBe('the plan');
  });
});

/** A second plain folder to import under another name (setup() only builds the first). */
async function setup2(s: { projectsRoot: string }) {
  put('second-src/a.md', 'mine');
  return { source2: path.join(tmp, 'second-src'), dest2: path.join(s.projectsRoot, 'second') };
}
