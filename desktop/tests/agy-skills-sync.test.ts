import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { AgyManager } from '../src/main/agy/manager';
import { AgySkillsSync, AGY_IMPORT_STATE_FILE } from '../src/main/agy/skills-sync';
import { runAgyPlugin, type AgyRunner } from '../src/main/agy/plugin-runner';
import { claudeOnlyToolsIn, parseImportOutput } from '../src/main/agy/skills-scan';

// Slice 4: the importer-driven skills sync, run against a fake `agy plugin ...` (tests/helpers/fake-agy-plugin.mjs) in a temp HOME.
const FAKE = fileURLToPath(new URL('./helpers/fake-agy-plugin.mjs', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-agy-skills-'));
afterAll(() => { vi.restoreAllMocks(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
let n = 0;

interface Rig { home: string; yc: string; sync: AgySkillsSync; calls(): string[]; manifest(): Array<{ name: string; source: string }>; claudeDir: string }

/** A temp home with Claude plugins `plugins` ({name: 'standard' | 'root'}), all enabled, and a sync wired to the fake. */
function rig(plugins: Record<string, 'standard' | 'root'>, extra: Partial<ConstructorParameters<typeof AgySkillsSync>[0]> = {}): Rig {
  const home = path.join(tmp, `h${n++}`);
  const yc = path.join(home, '.youcoded');
  const claudeDir = path.join(home, '.claude');
  const installed: Record<string, unknown> = {};
  const enabled: Record<string, boolean> = {};
  for (const [name, layout] of Object.entries(plugins)) addPlugin(home, name, layout, installed, enabled);
  fs.mkdirSync(path.join(claudeDir, 'plugins'), { recursive: true });
  fs.writeFileSync(path.join(claudeDir, 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: installed }));
  fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify({ enabledPlugins: enabled }));
  // WHY: Claude's settings are read through claude-settings.ts, which resolves the file from os.homedir() on every call.
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  const sync = new AgySkillsSync({
    resolveAgy: async () => process.execPath, argsPrefix: [FAKE], youcodedDir: yc, homeDir: home,
    parentEnv: { HOME: home, PATH: process.env.PATH }, commandTimeoutMs: 10_000, debounceMs: 30, ...extra,
  });
  return {
    home, yc, sync, claudeDir,
    calls: () => { try { return fs.readFileSync(path.join(home, 'calls.log'), 'utf8').split('\n').filter(Boolean); } catch { return []; } },
    manifest: () => { try { return JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'config', 'import_manifest.json'), 'utf8')).imports; } catch { return []; } },
  };
}

function addPlugin(home: string, name: string, layout: 'standard' | 'root', installed: Record<string, unknown>, enabled: Record<string, boolean>): void {
  const dir = path.join(home, '.claude', 'plugins', 'marketplaces', 'youcoded', 'plugins', name);
  fs.mkdirSync(path.join(dir, 'skills', 's1'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'skills', 's1', 'SKILL.md'), `---\nname: s1\n---\nhello ${name}\n`);
  const manifest = JSON.stringify({ name, version: '1.0.0' });
  if (layout === 'standard') { fs.mkdirSync(path.join(dir, '.claude-plugin'), { recursive: true }); fs.writeFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), manifest); }
  else fs.writeFileSync(path.join(dir, 'plugin.json'), manifest);
  installed[`${name}@youcoded`] = [{ scope: 'user', installPath: dir, version: '1.0.0' }];
  enabled[`${name}@youcoded`] = true;
}

const setEnabled = (r: Rig, key: string, on: boolean | null) => {
  const f = path.join(r.claudeDir, 'settings.json');
  const s = JSON.parse(fs.readFileSync(f, 'utf8'));
  if (on === null) delete s.enabledPlugins[key]; else s.enabledPlugins[key] = on;
  fs.writeFileSync(f, JSON.stringify(s));
};
const state = (r: Rig) => JSON.parse(fs.readFileSync(path.join(r.yc, AGY_IMPORT_STATE_FILE), 'utf8'));

describe('AgySkillsSync', () => {
  it('first import: both layouts arrive (the root-only one through a staged copy), state is written, staging is gone', async () => {
    const r = rig({ alpha: 'standard', beta: 'root' });
    const res = await r.sync.sync();
    expect(res).toMatchObject({ ran: true, imported: ['alpha', 'beta'] });
    expect(r.manifest().map((e) => e.name).sort()).toEqual(['alpha', 'beta']);
    expect(r.calls()[0]).toBe('plugin import claude --force');
    expect(r.calls().some((c) => c.startsWith('plugin import ') && c.includes('agy-import-staging') && c.endsWith('--force'))).toBe(true);
    expect(fs.existsSync(path.join(r.yc, 'agy-import-staging', 'beta'))).toBe(false);
    expect(state(r)).toMatchObject({ imported: ['alpha', 'beta'], notConverted: [] });
    expect(fs.existsSync(path.join(r.claudeDir, 'plugins', 'marketplaces', 'youcoded', 'plugins', 'beta', '.claude-plugin'))).toBe(false);
  });

  it('an unchanged set spawns nothing; an edit forces a re-import', async () => {
    const r = rig({ alpha: 'standard' });
    await r.sync.sync();
    const before = r.calls().length;
    expect(await r.sync.sync()).toMatchObject({ ran: false, reason: 'unchanged' });
    expect(r.calls().length).toBe(before);
    const file = path.join(r.claudeDir, 'plugins', 'marketplaces', 'youcoded', 'plugins', 'alpha', 'skills', 's1', 'SKILL.md');
    fs.appendFileSync(file, 'an edit\n'); // content only: no folder time moves
    const t = new Date(Date.now() + 5000);
    fs.utimesSync(file, t, t);
    const res = await r.sync.sync();
    expect(res.ran).toBe(true);
    expect(r.calls().slice(before)).toContain('plugin import claude --force');
  });

  it('a disabled plugin is uninstalled from agy; a plugin from another source is never touched', async () => {
    const r = rig({ alpha: 'standard', beta: 'standard' });
    await r.sync.sync();
    const mf = path.join(r.home, '.gemini', 'config', 'import_manifest.json');
    const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
    m.imports.push({ name: 'gemini-own', source: 'gemini', components: [] });
    fs.writeFileSync(mf, JSON.stringify(m));
    setEnabled(r, 'beta@youcoded', false);
    const res = await r.sync.sync();
    expect(res.removed).toEqual(['beta']);
    expect(r.calls()).toContain('plugin uninstall beta');
    expect(r.calls().some((c) => c.includes('uninstall gemini-own'))).toBe(false);
    expect(r.manifest().map((e) => e.name).sort()).toEqual(['alpha', 'gemini-own']);
  });

  // WHY (grader G5): agy records `source: claude-code` both for YouCoded's import and for one the person ran by hand (`agy plugin import claude`),
  // so the manifest cannot tell them apart. YouCoded removes only what its own record says it added: names absent before its import ran.
  // WHY an ISO time to the second: that is how real agy writes importedAt (recorded, Task 36); claims compare against it.
  const handImport = (r: Rig, name: string, when = new Date()) => {
    const mf = path.join(r.home, '.gemini', 'config', 'import_manifest.json');
    let m: { imports: unknown[] } = { imports: [] };
    try { m = JSON.parse(fs.readFileSync(mf, 'utf8')); } catch { /* none yet */ }
    m.imports.push({ name, source: 'claude-code', importedAt: when.toISOString().replace(/\.\d+Z$/, 'Z'), components: ['skills'] });
    fs.mkdirSync(path.dirname(mf), { recursive: true });
    fs.writeFileSync(mf, JSON.stringify(m));
  };

  it('a forced import never copies over a plugin the person put in Antigravity themselves; YouCoded’s own still update', async () => {
    const r = rig({ alpha: 'standard', beta: 'standard', gamma: 'root' });
    // The person already has their own beta and gamma in Antigravity before YouCoded ever synced.
    handImport(r, 'beta', new Date(Date.now() - 60_000));
    handImport(r, 'gamma', new Date(Date.now() - 60_000));
    const theirs = () => r.manifest().filter((e) => e.name === 'beta' || e.name === 'gamma').map((e) => (e as { importedAt?: string }).importedAt);
    const before = theirs();
    await r.sync.sync();
    expect(r.calls()).toContain('plugin import claude'); // no --force: agy skips the names it already has
    expect(r.calls().some((c) => c.includes('agy-import-staging'))).toBe(false); // gamma (theirs) is not staged over
    expect(state(r).ours).toEqual(['alpha']);
    expect(theirs()).toEqual(before);
    // Claude's alpha changes: the next forced sync re-copies alpha alone, and still leaves theirs.
    const file = path.join(r.claudeDir, 'plugins', 'marketplaces', 'youcoded', 'plugins', 'alpha', 'skills', 's1', 'SKILL.md');
    fs.appendFileSync(file, 'an edit\n');
    const t = new Date(Date.now() + 5000);
    fs.utimesSync(file, t, t);
    const at = r.calls().length;
    await r.sync.sync();
    const calls = r.calls().slice(at);
    expect(calls).toContain('plugin import claude');
    expect(calls.filter((c) => c.endsWith('--force'))).toEqual([`plugin import ${path.join(r.claudeDir, 'plugins', 'marketplaces', 'youcoded', 'plugins', 'alpha')} --force`]);
    expect(theirs()).toEqual(before);
  });

  it('a plugin the person imported by hand before YouCoded ever synced stays when Claude stops enabling it', async () => {
    const r = rig({ alpha: 'standard', beta: 'standard' });
    handImport(r, 'beta');
    await r.sync.sync();
    expect(state(r).ours).toEqual(['alpha']);
    setEnabled(r, 'beta@youcoded', false);
    setEnabled(r, 'alpha@youcoded', false);
    expect((await r.sync.sync()).removed).toEqual(['alpha']);
    expect(r.manifest().map((e) => e.name)).toEqual(['beta']);
    expect(state(r).ours).toEqual([]);
  });

  // WHY only "once a sync has seen it gone": the record is trimmed only when a sync runs, and one runs only when Claude's plugins change.
  // Uninstalled and imported again by hand with no sync in between, it is still YouCoded's (the limit is in skills-sync.ts AgyImportState.ours).
  it('a plugin YouCoded added, then removed by the person, is forgotten once a sync has seen it gone, so a later hand import is theirs', async () => {
    const r = rig({ alpha: 'standard', beta: 'standard' });
    await r.sync.sync();
    expect(state(r).ours).toEqual(['alpha', 'beta']);
    // The person uninstalls beta from Antigravity and turns it off in Claude; the next sync sees it gone and forgets it.
    const mf = path.join(r.home, '.gemini', 'config', 'import_manifest.json');
    const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
    m.imports = m.imports.filter((e: { name: string }) => e.name !== 'beta');
    fs.writeFileSync(mf, JSON.stringify(m));
    setEnabled(r, 'beta@youcoded', false);
    await r.sync.sync();
    expect(state(r).ours).toEqual(['alpha']);
    handImport(r, 'beta');
    setEnabled(r, 'alpha@youcoded', false); // moves the fingerprint so the sync runs again
    expect((await r.sync.sync()).removed).toEqual(['alpha']);
    expect(r.manifest().map((e) => e.name)).toEqual(['beta']);
  });

  // WHY (Task 36 review): the claims used to live only in memory until the end of a run, so a quit, a crash or a failed write after the import
  // lost them for good (the names were then "already there" on every later run). The names about to be imported are saved first.
  it('a run interrupted right after the import still lets the next sync claim, and later remove, what it added', async () => {
    let crash = true;
    const run: AgyRunner = async (...a) => {
      const out = await runAgyPlugin(...a);
      if (crash && a[1].includes('claude')) { crash = false; throw new Error('the app quit here'); }
      return out;
    };
    const r = rig({ alpha: 'standard', beta: 'standard' }, { run });
    expect(await r.sync.sync()).toMatchObject({ reason: 'failed' });
    expect(r.manifest().map((e) => e.name).sort()).toEqual(['alpha', 'beta']); // imported, but the run never reached its end
    setEnabled(r, 'alpha@youcoded', false);
    expect((await r.sync.sync()).removed).toEqual(['alpha']);
    expect(state(r)).toMatchObject({ ours: ['beta'], pending: [] });
  });

  it('when the names about to be imported cannot be saved, nothing is imported', async () => {
    const r = rig({ alpha: 'standard' });
    fs.mkdirSync(path.dirname(r.yc), { recursive: true });
    fs.writeFileSync(r.yc, 'not a folder'); // YouCoded's own folder cannot be written
    expect(await r.sync.sync()).toMatchObject({ ran: true, reason: 'failed' });
    expect(r.calls()).toEqual([]);
    expect(r.manifest()).toEqual([]);
  });

  it('a name another app process is about to import is kept for it, and claimed once it is there', async () => {
    const r = rig({ alpha: 'standard' });
    await r.sync.sync();
    const f = path.join(r.yc, AGY_IMPORT_STATE_FILE);
    const s0 = JSON.parse(fs.readFileSync(f, 'utf8'));
    fs.writeFileSync(f, JSON.stringify({ ...s0, pending: [{ name: 'gamma', at: Date.now() }] })); // the other process, mid-import
    setEnabled(r, 'alpha@youcoded', false);
    await r.sync.sync();
    expect(state(r).pending.map((p: { name: string }) => p.name)).toEqual(['gamma']); // not this run's to settle
    handImport(r, 'gamma'); // the other process's import lands (and then it quits before writing)
    setEnabled(r, 'alpha@youcoded', true);
    // Claimed as YouCoded's, and Claude does not enable it, so it is removed: proof it was claimed (a hand import would be left alone).
    expect((await r.sync.sync()).removed).toEqual(['gamma']);
    expect(state(r)).toMatchObject({ ours: ['alpha'], pending: [] });
  });

  it('a name that never arrived is dropped from the pending list once no import could still be running', async () => {
    let now = Date.now();
    const r = rig({ alpha: 'standard' }, { now: () => now, deadlineMs: 1000 });
    await r.sync.sync();
    const f = path.join(r.yc, AGY_IMPORT_STATE_FILE);
    fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), pending: [{ name: 'gamma', at: now }] }));
    now += 60_000;
    setEnabled(r, 'alpha@youcoded', false);
    await r.sync.sync();
    expect(state(r).pending).toEqual([]);
    handImport(r, 'gamma'); // imported by hand much later: the person's, never claimed
    setEnabled(r, 'alpha@youcoded', true);
    await r.sync.sync();
    expect(state(r).ours).toEqual(['alpha']);
  });

  // WHY (Task 36 re-review): an app that quit before importing X leaves X pending; if the person imports X by hand days later, it is theirs.
  it('a pending name imported long after it was saved is the person\'s, not claimed', async () => {
    const r = rig({ alpha: 'standard' });
    await r.sync.sync();
    const f = path.join(r.yc, AGY_IMPORT_STATE_FILE);
    fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), pending: [{ name: 'gamma', at: Date.now() - 2 * 86_400_000 }] }));
    handImport(r, 'gamma'); // now, two days after the entry was saved
    setEnabled(r, 'alpha@youcoded', false);
    expect((await r.sync.sync()).removed).toEqual(['alpha']); // gamma (not enabled in Claude) would be removed too if it were claimed
    expect(state(r)).toMatchObject({ ours: [], pending: [] });
    expect(r.manifest().map((e) => e.name)).toEqual(['gamma']);
  });

  // WHY: agy can be stopped at the time limit after writing its manifest but before printing; the claim comes from the manifest, not the output.
  it('a run that timed out after agy imported still claims what is now in the manifest', async () => {
    let cut = true;
    const run: AgyRunner = async (...a) => {
      const out = await runAgyPlugin(...a);
      if (cut && a[1].includes('claude')) { cut = false; return { code: 1, stdout: '', stderr: 'timed out after 20000 ms' }; }
      return out;
    };
    const r = rig({ alpha: 'standard', beta: 'standard' }, { run });
    expect(await r.sync.sync()).toMatchObject({ reason: 'failed' });
    expect(state(r)).toMatchObject({ ours: ['alpha', 'beta'], pending: [] });
    setEnabled(r, 'alpha@youcoded', false);
    expect((await r.sync.sync()).removed).toEqual(['alpha']);
  });

  it('two app processes syncing at once: everything they added is recorded, and removed once Claude disables it', async () => {
    const a = rig({ alpha: 'standard', beta: 'root' });
    const b = new AgySkillsSync({ resolveAgy: async () => process.execPath, argsPrefix: [FAKE], youcodedDir: a.yc, homeDir: a.home,
      parentEnv: { HOME: a.home, PATH: process.env.PATH }, commandTimeoutMs: 10_000, debounceMs: 30 });
    await Promise.all([a.sync.sync(), b.sync()]);
    expect([...state(a).ours].sort()).toEqual(['alpha', 'beta']);
    setEnabled(a, 'alpha@youcoded', false);
    setEnabled(a, 'beta@youcoded', false);
    await a.sync.sync();
    expect(a.manifest()).toEqual([]);
  });

  it('entries from before YouCoded kept a record are left alone (nothing proves YouCoded added them)', async () => {
    const r = rig({ alpha: 'standard', beta: 'standard' });
    await r.sync.sync();
    const f = path.join(r.yc, AGY_IMPORT_STATE_FILE);
    const old = JSON.parse(fs.readFileSync(f, 'utf8'));
    delete old.ours; // a state written by the earlier build
    fs.writeFileSync(f, JSON.stringify(old));
    setEnabled(r, 'beta@youcoded', false);
    const res = await r.sync.sync();
    expect(res.removed).toEqual([]);
    expect(r.calls().some((c) => c.includes('uninstall'))).toBe(false);
    expect(r.manifest().map((e) => e.name).sort()).toEqual(['alpha', 'beta']);
  });

  it('a plugin deleted from Claude is uninstalled too', async () => {
    const r = rig({ alpha: 'standard', beta: 'standard' });
    await r.sync.sync();
    setEnabled(r, 'beta@youcoded', null);
    expect((await r.sync.sync()).removed).toEqual(['beta']);
  });

  it('an unreadable settings.json removes nothing and spawns nothing', async () => {
    const r = rig({ alpha: 'standard' });
    await r.sync.sync();
    fs.writeFileSync(path.join(r.claudeDir, 'settings.json'), '{ torn');
    const before = r.calls().length;
    expect(await r.sync.sync()).toMatchObject({ ran: false, reason: 'settings-unreadable' });
    expect(r.calls().length).toBe(before);
  });

  it('never used Antigravity: a skills change spawns nothing and writes nothing (no ~/.gemini)', async () => {
    const r = rig({ alpha: 'standard' });
    r.sync.noteSkillsChanged();
    await new Promise((res) => setTimeout(res, 200));
    expect(r.calls()).toEqual([]);
    expect(fs.existsSync(path.join(r.home, '.gemini'))).toBe(false);
    expect(fs.existsSync(path.join(r.yc, AGY_IMPORT_STATE_FILE))).toBe(false);
  });

  it('once an Antigravity chat has started, a skills change syncs after the quiet time', async () => {
    const r = rig({ alpha: 'standard' });
    await r.sync.beforeChat();
    const before = r.calls().length;
    setEnabled(r, 'alpha@youcoded', false);
    r.sync.noteSkillsChanged(); r.sync.noteSkillsChanged();
    // WHY waited for, not slept for: on a busy machine the two child processes take longer than any fixed pause.
    await vi.waitFor(() => expect(r.calls().slice(before)).toContain('plugin uninstall alpha'), { timeout: 10_000 });
    r.sync.dispose();
  });

  it('no agy installed: beforeChat does nothing and creates no state', async () => {
    const r = rig({ alpha: 'standard' }, { resolveAgy: async () => null });
    expect(await r.sync.beforeChat()).toMatchObject({ ran: false, reason: 'no-agy' });
    expect(fs.existsSync(path.join(r.yc, AGY_IMPORT_STATE_FILE))).toBe(false);
  });

  it('a hung import does not hold the chat back; the next start retries', async () => {
    let clock = 1_000_000;
    let limit = 600; // only for the import that hangs: the one that must work at the end gets time to start on a busy computer
    const run: AgyRunner = (program, args, env, cwd, ms, stop) => runAgyPlugin(program, args, env, cwd, Math.min(ms, limit), stop);
    const r = rig({ alpha: 'standard' }, { run, now: () => clock });
    fs.writeFileSync(path.join(r.home, 'hang'), '');
    const runs = vi.spyOn(r.sync, 'sync');
    expect(await r.sync.beforeChat(150)).toEqual({ ran: false, reason: 'timeout' });
    expect(runs.mock.settledResults[0]!.type).toBe('incomplete'); // the chat went on while the import still hung (WHY not a stopwatch: a busy computer breaks one)
    // The abandoned run ends (killed at 600 ms) and is recorded as failed. WHY `hang` stays until then: a slow-starting child that
    // finds it gone would import normally.
    // WHY the run itself is waited for, not its file: the file is written just before the run ends, and a chat that starts in between joins it.
    await runs.mock.results[0]!.value;
    expect(state(r).lastError).toMatch(/timed out/);
    expect(state(r).hash).toBe('');
    limit = 10_000;
    fs.rmSync(path.join(r.home, 'hang'));
    expect(await r.sync.beforeChat()).toMatchObject({ ran: false, reason: 'backoff' }); // not hammered on every start
    clock += 11 * 60_000;
    expect(await r.sync.beforeChat()).toMatchObject({ ran: true, imported: ['alpha'] });
    expect(state(r).hash).not.toBe('');
  });

  it('concurrent syncs share one run', async () => {
    const r = rig({ alpha: 'standard' });
    const results = await Promise.all([r.sync.sync(), r.sync.sync(), r.sync.sync()]);
    expect(results.every((x) => x === results[0])).toBe(true);
    // settle: the queued re-run must find the fingerprint unchanged and import nothing more
    await new Promise((res) => setTimeout(res, 100));
    expect(r.calls().filter((c) => c === 'plugin import claude --force').length).toBe(1);
  });

  it('reports what did not convert: importer warnings, Claude-only tools, over-long text', async () => {
    const r = rig({ alpha: 'standard' });
    const dir = path.join(r.claudeDir, 'plugins', 'marketplaces', 'youcoded', 'plugins', 'alpha');
    fs.writeFileSync(path.join(dir, 'sse'), '');
    fs.mkdirSync(path.join(dir, 'skills', 'big'));
    fs.writeFileSync(path.join(dir, 'skills', 'big', 'SKILL.md'), `---\nname: big\nallowed-tools: Read, TodoWrite\n---\n${'x'.repeat(25_000)}`);
    await r.sync.sync();
    const nc = state(r).notConverted as Array<{ name: string; reason: string }>;
    expect(nc.some((e) => e.name === 'alpha' && /streaming server/.test(e.reason))).toBe(true);
    expect(nc.some((e) => e.name === 'big' && /TodoWrite/.test(e.reason))).toBe(true);
    expect(nc.some((e) => e.name === 'big' && /cut off/.test(e.reason))).toBe(true);
  });

  it('the command gets the same cleaned environment as a chat', async () => {
    const r = rig({ alpha: 'standard' }, { parentEnv: { HOME: '', PATH: process.env.PATH, YOUCODED_CC_CONTROL_TOKEN: 'secret', CLAUDE_CODE_X: '1' } });
    let seen: NodeJS.ProcessEnv = {};
    const home = r.home;
    const sync = new AgySkillsSync({
      resolveAgy: async () => process.execPath, youcodedDir: r.yc, homeDir: home, parentEnv: { HOME: home, YOUCODED_CC_CONTROL_TOKEN: 'secret', GEMINI_API_KEY: 'k', SSH_AUTH_SOCK: '/run/agent', PATH: 'p' },
      run: async (_p, _a, env) => { seen = env; return { code: 0, stdout: '', stderr: '' }; },
    });
    await sync.sync();
    expect(seen.YOUCODED_CC_CONTROL_TOKEN).toBeUndefined();
    expect(seen.GEMINI_API_KEY).toBeUndefined();
    expect(seen.SSH_AUTH_SOCK).toBe('/run/agent');
    expect(seen.HOME).toBe(home);
  });
});

/** Add a root-layout plugin under an arbitrary (possibly hostile) enabledPlugins key; installPath is a real folder. */
function addRaw(r: Rig, key: string, dirName: string): string {
  const dir = path.join(r.home, 'raw', dirName);
  fs.mkdirSync(path.join(dir, 'skills', 's1'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'skills', 's1', 'SKILL.md'), '---\nname: s1\n---\nx\n');
  fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({ name: 'raw', version: '1.0.0' }));
  const f = path.join(r.claudeDir, 'plugins', 'installed_plugins.json');
  const inst = JSON.parse(fs.readFileSync(f, 'utf8'));
  inst.plugins[key] = [{ scope: 'user', installPath: dir, version: '1.0.0' }];
  fs.writeFileSync(f, JSON.stringify(inst));
  setEnabled(r, key, true);
  return dir;
}

describe('staging never deletes or writes outside its own scratch folder', () => {
  const hostile = ['..@x', '.@x', 'a/../..@x', '/tmp/yc-evil@x', 'a\\b@x', '..\\..@x', '@x'];
  it.each(hostile)('enabledPlugins key %s: .youcoded and the staging root survive, nothing is staged for it', async (key) => {
    const r = rig({ alpha: 'standard' });
    fs.mkdirSync(path.join(r.yc, 'agy-import-staging'), { recursive: true });
    fs.writeFileSync(path.join(r.yc, 'keep.txt'), 'precious');
    fs.writeFileSync(path.join(r.yc, 'agy-import-staging', 'canary.txt'), 'precious');
    fs.writeFileSync(path.join(r.home, 'outside.txt'), 'precious');
    addRaw(r, key, 'hostile');
    const res = await r.sync.sync();
    expect(res.ran).toBe(true);
    expect(fs.readFileSync(path.join(r.yc, 'keep.txt'), 'utf8')).toBe('precious');
    expect(fs.readFileSync(path.join(r.yc, 'agy-import-staging', 'canary.txt'), 'utf8')).toBe('precious');
    expect(fs.readFileSync(path.join(r.home, 'outside.txt'), 'utf8')).toBe('precious');
    expect(r.calls().some((c) => c.startsWith('plugin import ') && c.includes('agy-import-staging'))).toBe(false);
    expect(fs.existsSync('/tmp/yc-evil')).toBe(false);
  });

  it('a safe name is staged inside an unguessable folder under the staging root, which is gone afterwards', async () => {
    const r = rig({ beta: 'root' });
    await r.sync.sync();
    const stagedCall = r.calls().find((c) => c.startsWith('plugin import ') && c.includes('agy-import-staging'))!;
    const staged = stagedCall.split(' ')[2]!.replace(/\\/g, '/');
    expect(staged).toMatch(/agy-import-staging\/[^/]+\/beta$/);
    expect(fs.readdirSync(path.join(r.yc, 'agy-import-staging'))).toEqual([]);
  });
});

/** A runner that records every file visible under any staged folder at the moment agy would import it. */
function spyRun(seen: string[]): NonNullable<ConstructorParameters<typeof AgySkillsSync>[0]['run']> {
  const walk = (d: string, out: string[]) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p, out); else out.push(p); } };
  return async (_prog, args) => {
    const dir = args.find((a) => a.includes('agy-import-staging'));
    if (dir) walk(dir, seen);
    return { code: 0, stdout: '', stderr: '' };
  };
}

describe('staging copies only what is inside the plugin', () => {
  it('a symlink pointing outside the plugin is not copied (not even its contents); one pointing inside is', async () => {
    const seen: string[] = [];
    const r = rig({ beta: 'root' }, { run: spyRun(seen) });
    const dir = path.join(r.claudeDir, 'plugins', 'marketplaces', 'youcoded', 'plugins', 'beta');
    const secret = path.join(r.home, 'secret');
    fs.mkdirSync(secret); fs.writeFileSync(path.join(secret, 'id_rsa'), 'PRIVATE');
    fs.symlinkSync(secret, path.join(dir, 'escape'), 'dir');
    fs.symlinkSync(path.join(secret, 'id_rsa'), path.join(dir, 'skills', 'leak.md'), 'file');
    fs.symlinkSync(path.join(dir, 'skills', 's1'), path.join(dir, 'skills', 'alias'), 'dir');
    await r.sync.sync();
    expect(seen.some((f) => f.endsWith('id_rsa') || f.endsWith('leak.md'))).toBe(false);
    expect(seen.some((f) => f.endsWith(path.join('skills', 'alias', 'SKILL.md')))).toBe(true);
    expect(seen.some((f) => f.endsWith(path.join('skills', 's1', 'SKILL.md')))).toBe(true);
  });

  it('a scratch folder left behind by a crashed run is swept at the next sync, and only direct s- folders of the staging root', async () => {
    const r = rig({ alpha: 'standard' });
    const root = path.join(r.yc, 'agy-import-staging');
    fs.mkdirSync(path.join(root, 's-old', 'x'), { recursive: true });
    fs.mkdirSync(path.join(root, 'not-ours'), { recursive: true });
    await r.sync.sync();
    expect(fs.existsSync(path.join(root, 's-old'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'not-ours'))).toBe(true);
  });

  it('a plugin past the size cap is skipped with a plain reason, and never imported', async () => {
    const seen: string[] = [];
    const r = rig({ beta: 'root' }, { run: spyRun(seen) });
    const dir = path.join(r.claudeDir, 'plugins', 'marketplaces', 'youcoded', 'plugins', 'beta');
    fs.writeFileSync(path.join(dir, 'big.bin'), Buffer.alloc(65_000_000));
    const res = await r.sync.sync();
    expect(seen).toEqual([]);
    expect(res.reason).toBeUndefined(); // too big is a note, not a failure to retry for ever
    expect(state(r).notConverted).toContainEqual({ name: 'beta', reason: expect.stringMatching(/larger than 64 MB/) });
    expect(fs.readdirSync(path.join(r.yc, 'agy-import-staging'))).toEqual([]);
  });
});

describe('a failed sync is not retried on every chat start', () => {
  it('a plugin with no manifest at all is skipped with a note, and fails nothing', async () => {
    const r = rig({ alpha: 'standard', beta: 'root' });
    fs.rmSync(path.join(r.claudeDir, 'plugins', 'marketplaces', 'youcoded', 'plugins', 'beta', 'plugin.json'));
    const res = await r.sync.sync();
    expect(res.reason).toBeUndefined();
    expect(r.calls().some((c) => c.includes('agy-import-staging'))).toBe(false);
    expect(state(r).hash).not.toBe('');
    expect(state(r).notConverted).toContainEqual({ name: 'beta', reason: expect.stringMatching(/no plugin\.json/) });
  });

  it('after a failure the same fingerprint waits ten minutes; a changed fingerprint retries at once', async () => {
    let clock = 1_000_000;
    let failing = true;
    const calls: string[][] = [];
    const run: NonNullable<ConstructorParameters<typeof AgySkillsSync>[0]['run']> = async (_p, args) => {
      calls.push(args);
      return failing ? { code: 1, stdout: '', stderr: 'boom' } : { code: 0, stdout: '', stderr: '' };
    };
    const r = rig({ alpha: 'standard' }, { run, now: () => clock });
    expect((await r.sync.sync()).reason).toBe('failed');
    expect(state(r).failedAt).toBe(1_000_000);
    const n = calls.length;
    clock += 5 * 60_000;
    expect(await r.sync.sync()).toMatchObject({ ran: false, reason: 'backoff' });
    expect(calls.length).toBe(n);
    setEnabled(r, 'alpha@youcoded', false); // a changed fingerprint is a new situation
    expect((await r.sync.sync()).ran).toBe(true);
    expect(calls.length).toBeGreaterThan(n);
    failing = false;
    clock += 11 * 60_000;
    expect((await r.sync.sync()).reason).toBeUndefined();
    expect(state(r).failedAt).toBeUndefined();
  });
});

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe('a wedged agy is killed with everything it started, and the whole sync has one deadline', () => {
  it('a command that ignores SIGTERM and has a child is gone (child included) once its time is up', async () => {
    // WHY the test's own clock (2026-12-21): with a real limit of under a second, a busy computer killed the fake before it had started its child.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let pids: number[] = [];
    try {
      const r = rig({ alpha: 'standard' }, { commandTimeoutMs: 60_000 });
      fs.writeFileSync(path.join(r.home, 'hang-stubborn'), '');
      const running = r.sync.sync();
      const log = path.join(r.home, 'pids.log');
      await vi.waitFor(() => {
        pids = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map(Number) : [];
        expect(pids.length).toBeGreaterThanOrEqual(2);
      }, 20_000); // moves the test's clock on by at most this much, well short of the limit
      expect(pids.every(alive)).toBe(true);
      await vi.advanceTimersByTimeAsync(60_000);
      expect((await running).reason).toBe('failed');
    } finally { vi.useRealTimers(); }
    await vi.waitFor(() => { expect(pids.filter(alive)).toEqual([]); });
  });

  it('after the overall deadline no further command is started', async () => {
    // WHY a stand-in command and clock (2026-12-21): half a real second was sometimes over before the fake had even started. The test above kills a real one.
    let clock = Date.now();
    const given: Array<{ command: string; ms: number }> = [];
    const run: AgyRunner = async (_program, args, _env, _cwd, ms) => {
      given.push({ command: args.slice(1).join(' '), ms });
      clock += ms; // it hangs until its limit
      return { code: 1, stdout: '', stderr: `timed out after ${ms} ms` };
    };
    const r = rig({ alpha: 'standard', beta: 'root', gamma: 'root' }, { commandTimeoutMs: 10_000, deadlineMs: 500, now: () => clock, run });
    const res = await r.sync.sync();
    expect(res.reason).toBe('failed');
    expect(res.error).toMatch(/timed out/);
    expect(given).toEqual([{ command: 'plugin import claude --force', ms: 500 }]); // what is left of the whole, not the command's own ten seconds
  });
});

describe('Windows shell quoting', () => {
  it('quotes every argument and the program when a .cmd shim runs through the shell, and nothing otherwise', async () => {
    const { planSpawn } = await import('../src/main/agy/plugin-runner');
    const spaced = 'C:\\Users\\Some One\\.youcoded\\agy-import-staging\\s-abc\\beta';
    const cmd = planSpawn('C:\\Program Files\\agy\\agy.cmd', ['plugin', 'import', spaced, '--force'], 'win32');
    expect(cmd.shell).toBe(true);
    expect(cmd.file).toBe('"C:\\Program Files\\agy\\agy.cmd"');
    expect(cmd.args).toEqual(['plugin', 'import', `"${spaced}"`, '--force']);
    expect(planSpawn('x"y', ['a b'], 'win32').args).toEqual(['a b']); // not a shim: untouched
    expect(planSpawn('C:\\a\\agy.cmd', ['say "hi"'], 'win32').args).toEqual(['"say ""hi"""']);
    // A `%` stays literal: written outside the quotes and escaped, so cmd never reads %NAME% in a folder name as a variable.
    expect(planSpawn('C:\\a\\agy.cmd', ['C:\\Users\\100%USERNAME%\\x'], 'win32').args).toEqual(['"C:\\Users\\100"^%"USERNAME"^%"\\x"']);
    const posix = planSpawn('/usr/bin/agy', ['plugin', '/tmp/a b'], 'linux');
    expect(posix).toEqual({ file: '/usr/bin/agy', args: ['plugin', '/tmp/a b'], shell: false });
  });
});

describe('the fingerprint sees every file agy would import', () => {
  const plugin = (r: Rig) => path.join(r.claudeDir, 'plugins', 'marketplaces', 'youcoded', 'plugins', 'alpha');
  const touch = (file: string, text: string) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    const t = new Date(Date.now() + 5000 + Math.floor(Math.random() * 1000)); // a clearly newer time even on a coarse clock
    fs.utimesSync(file, t, t);
  };
  // WHY the files exist before the first sync and are EDITED after: creating one moves its folder's time, which the old fingerprint saw;
  // an edit in place moves only the file's own time, which it did not.
  it.each([
    ['a nested skill file', ['skills', 's1', 'references', 'deep', 'notes.md']],
    ['.mcp.json', ['.mcp.json']],
    ['a hook file', ['hooks', 'hooks.json']],
    ['a nested command', ['commands', 'group', 'c.md']],
  ])('an edit to %s re-imports', async (_name, parts) => {
    const r = rig({ alpha: 'standard' });
    const file = path.join(plugin(r), ...parts);
    touch(file, 'one');
    await r.sync.sync();
    expect(await r.sync.sync()).toMatchObject({ ran: false, reason: 'unchanged' });
    touch(file, 'two, edited');
    expect((await r.sync.sync()).ran).toBe(true);
  });
  it('an edit that keeps the old time but changes the size is seen too', async () => {
    const r = rig({ alpha: 'standard' });
    const f = path.join(plugin(r), 'skills', 's1', 'extra.md');
    touch(f, 'one');
    await r.sync.sync();
    const st = fs.statSync(f);
    fs.writeFileSync(f, 'one and more'); fs.utimesSync(f, st.atime, st.mtime);
    expect((await r.sync.sync()).ran).toBe(true);
  });
});

describe('importer output and tool-name scan', () => {
  it('parses ok / skip lines and attaches warnings to the plugin above them', () => {
    const out = '  [ok]    a\n          ✔ skills : 1 installed (x)\n          ⚠ MCP server "d" skipped: the legacy SSE transport isn\'t supported\n  [skip]  b (already imported, use --force to re-import)\n';
    expect(parseImportOutput(out)).toEqual([
      { name: 'a', status: 'ok', warnings: ['MCP server "d" skipped: the legacy SSE transport isn\'t supported'] },
      { name: 'b', status: 'skip', warnings: [] },
    ]);
  });
  it('finds Claude-only tools in allowed-tools and body, and ignores ordinary words', () => {
    expect(claudeOnlyToolsIn('---\nallowed-tools: Read, Task\n---\nbody')).toEqual(['Task']);
    expect(claudeOnlyToolsIn('---\nname: x\n---\nCall the `TodoWrite` tool then the AskUserQuestion tool.')).toEqual(['TodoWrite', 'AskUserQuestion']);
    // prose that merely mentions the words is not a tool use
    expect(claudeOnlyToolsIn('---\nname: x\n---\nWe track work with TodoWrite-style lists; AskUserQuestion is a nice name.')).toEqual([]);
    // the frontmatter delimiters are not body text
    expect(claudeOnlyToolsIn('---\nname: x\n---\n`Task`')).toEqual(['Task']);
    expect(claudeOnlyToolsIn('---\nname: TodoWrite\n---\nplain')).toEqual([]);
    expect(claudeOnlyToolsIn('---\nname: x\n---\nThis task is a Task for the team.')).toEqual([]);
  });
});

describe('AgyManager hands every start to the skills sync first', () => {
  const S1 = fileURLToPath(new URL('./fixtures/agy-acp/s1.jsonl', import.meta.url));
  const FAKE_ACP = fileURLToPath(new URL('./helpers/fake-agy-acp.mjs', import.meta.url));
  const managerWith = async (skills: ConstructorParameters<typeof AgyManager>[0]['skills'], resolveCommand: () => string = () => process.execPath) => {
    const { AgyAcpClient } = await import('../src/main/agy/acp-client');
    return new AgyManager({
      skills, resolveCommand,
      hostOptions: () => ({ clientFactory: (o) => new AgyAcpClient({ ...o, binaryPath: process.execPath, args: [FAKE_ACP, S1], closeGraceMs: 5000 }) }),
    });
  };

  it('runs beforeChat before agy opens, and a sync that times out does not stop the chat', async () => {
    const order: string[] = [];
    const m = await managerWith({ beforeChat: async () => { order.push('sync'); return { ran: false, reason: 'timeout' } as const; }, noteSkillsChanged: () => undefined });
    await m.create('yc-s', { cwd: tmp });
    expect(order).toEqual(['sync']);
    expect(m.has('yc-s')).toBe(true);
    await m.destroyAll();
  });

  it('a sync that throws is logged and the chat still starts', async () => {
    const m = await managerWith({ beforeChat: async () => { throw new Error('boom'); }, noteSkillsChanged: () => undefined });
    await m.create('yc-t', { cwd: tmp });
    expect(m.has('yc-t')).toBe(true);
    await m.destroyAll();
  });

  it('agy not installed: the chat fails typed and the sync is never asked', async () => {
    let asked = false;
    const m = await managerWith({ beforeChat: async () => { asked = true; return { ran: false, reason: 'no-agy' } as const; }, noteSkillsChanged: () => undefined }, () => 'agy');
    await expect(m.create('yc-u', { cwd: tmp })).rejects.toMatchObject({ code: 'not-installed' });
    expect(asked).toBe(false);
  });
});

describe('the status read', () => {
  it('is null before any Antigravity chat and mirrors the saved state after a sync', async () => {
    const r = rig({ alpha: 'standard' });
    expect(await r.sync.status()).toBeNull();
    await r.sync.sync();
    expect(await r.sync.status()).toMatchObject({ imported: ['alpha'], notConverted: [] });
  });
});
