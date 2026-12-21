import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgyReporterPlugin, REPORTER_PLUGIN, REPORTER_STATE_FILE, REPORTER_VERSION, reporterFiles } from '../src/main/agy/reporter-plugin';
import { runAgyPlugin, type AgyRunner } from '../src/main/agy/plugin-runner';
import { removeDir, tempDir } from './helpers/agy-reports';

// Installing the reporter plugin. `agy` is a function here; its answers are the ones measured on agy 1.5.32 (`plugin list --json`).
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) removeDir(d); });

interface Listed { name: string; enabled: boolean; version: string }
function rig(listed: Listed[] = [], opts: { accepted?: boolean; platform?: NodeJS.Platform; agyVersion?: string; env?: NodeJS.ProcessEnv } = {}) {
  const home = tempDir();
  dirs.push(home);
  const calls: string[] = [];
  const agy = { listed, version: opts.agyVersion ?? '1.5.32', listAnswer: undefined as string | undefined, whileListing: async () => { /* nothing happens meanwhile */ }, whileInstalling: async () => { /* nothing happens meanwhile */ }, installCode: 0, staged: {} as Record<string, string>, homes: new Set<string | undefined>(), updateTo: undefined as string | undefined, updateCode: 0, helpListsUpdate: true };
  const ok = (stdout = '') => ({ code: 0, stdout, stderr: '' });
  const run: AgyRunner = async (_program, args, env) => {
    calls.push(args[0] === 'plugin' ? args[1] : args[0]);
    agy.homes.add(env.HOME);
    if (args[0] === '--version') return ok(`${agy.version}\n`);
    // `agy update`: its own words on 1.6.0 (from the program's text): "Update successful! Please restart agy." / "You are already on the latest version."
    // `agy --help`: Go's usage text, then "Available subcommands:" (1.6.0). An older agy may not list `update`.
    if (args[0] === '--help') return { code: 0, stdout: '', stderr: `Usage of agy:\n  --continue  Continue\n\nAvailable subcommands:\n  acp             Start the ACP server\n${agy.helpListsUpdate ? '  update          Update CLI\n' : ''}  usage           Show account quota usage\n` };
    if (args[0] === 'update') {
      if (agy.updateCode) return { code: agy.updateCode, stdout: '', stderr: 'failed to check for updates' };
      if (agy.updateTo) { agy.version = agy.updateTo; return ok('Update successful! Please restart agy.\n'); }
      return ok('You are already on the latest version.\n');
    }
    switch (args[1]) {
      case 'list': await agy.whileListing(); return ok(agy.listAnswer ?? JSON.stringify(agy.listed));
      case 'uninstall': agy.listed = agy.listed.filter((p) => p.name !== args[2]); return ok();
      case 'enable': case 'disable': agy.listed = agy.listed.map((p) => (p.name === args[2] ? { ...p, enabled: args[1] === 'enable' } : p)); return ok();
    }
    for (const name of fs.readdirSync(args[2])) agy.staged[name] = fs.readFileSync(path.join(args[2], name), 'utf8');
    if (agy.installCode) return { code: agy.installCode, stdout: '', stderr: 'no room' };
    const before = agy.listed.find((p) => p.name === REPORTER_PLUGIN); // measured: installing over a disabled copy leaves it disabled
    agy.listed = [...agy.listed.filter((p) => p !== before), { ...JSON.parse(agy.staged['plugin.json']), enabled: before?.enabled ?? true }];
    await agy.whileInstalling();
    return ok();
  };
  const yc = path.join(home, '.youcoded');
  const logs: string[] = [];
  /** A fresh run of the app. */
  const app = (resolveAgy: () => Promise<string | null> = async () => '/bin/agy') =>
    new AgyReporterPlugin({ resolveAgy, youcodedDir: yc, homeDir: home, run, platform: opts.platform ?? 'linux', parentEnv: { HOME: '/somewhere/else', ...opts.env }, log: (m) => logs.push(m) });
  /** A fresh run of the app that starts one chat. */
  const chat = async () => {
    const plugin = app();
    if (opts.accepted !== false) await plugin.accept();
    await plugin.beforeChat();
    return plugin;
  };
  const count = (command: string) => calls.filter((c) => c === command).length;
  const state = () => { try { return JSON.parse(fs.readFileSync(path.join(yc, REPORTER_STATE_FILE), 'utf8')); } catch { return null; } };
  return { home, yc, agy, calls, logs, app, chat, count, state, installs: () => count('install'), ours: () => agy.listed.find((p) => p.name === REPORTER_PLUGIN) };
}
const ours = (over: Partial<Listed> = {}): Listed => ({ name: REPORTER_PLUGIN, enabled: true, version: REPORTER_VERSION, ...over });
const other: Listed = { name: 'somebody-elses', enabled: true, version: '1.0.0' };

describe('AgyReporterPlugin', () => {
  it('installs on the first chat, into the given home, asks once per app run and leaves no scratch copy', async () => {
    const r = rig();
    const plugin = await r.chat();
    await plugin.beforeChat();
    expect(r.calls).toEqual(['--version', 'list', 'install']);
    expect(r.agy.staged).toEqual(reporterFiles('linux'));
    expect([...r.agy.homes]).toEqual([r.home]);
    expect(r.state()).toEqual({ accepted: true, version: REPORTER_VERSION });
    expect(fs.readdirSync(path.join(r.yc, 'agy-import-staging'))).toEqual([]);
    await r.chat();
    expect(r.installs()).toBe(1);
  });

  it('runs nothing until the person has accepted it, then installs at the next chat', async () => {
    const r = rig([], { accepted: false });
    const plugin = await r.chat();
    expect(r.calls).toEqual([]);
    expect(await plugin.install()).toEqual({ ok: false, reason: 'not-accepted' });
    expect(r.calls).toEqual([]);
    await plugin.accept();
    await plugin.beforeChat();
    expect(r.installs()).toBe(1);
  });

  it('is installed on Windows too, with its Windows files (proved on a real Windows runner: agy-install-real.test.ts)', async () => {
    const r = rig([], { platform: 'win32' });
    const plugin = await r.chat();
    expect(r.installs()).toBe(1);
    expect(r.agy.staged).toEqual(reporterFiles('win32'));
    expect(await plugin.install()).toEqual({ ok: true });
  });

  it.each(['1.5.29', '1.4.99', '0.9', 'who knows', ''])('is not installed when `agy --version` says "%s"', async (agyVersion) => {
    const r = rig([], { agyVersion });
    const plugin = await r.chat();
    expect((await plugin.install()).ok).toBe(false);
    expect(r.installs()).toBe(0);
    expect(r.state()).toEqual({ accepted: true });
  });

  it.each(['1.5.30', '1.6.0', '2.0.0'])('is installed on Antigravity %s', async (agyVersion) => {
    const r = rig([], { agyVersion });
    await r.chat();
    expect(r.installs()).toBe(1);
  });

  it('switches off our own copy, and only ours, on an older Antigravity, and back on once it is updated, in the same app run', async () => {
    const r = rig([other, ours()], { agyVersion: '1.5.29' });
    const plugin = await r.chat();
    expect(r.agy.listed).toEqual([other, ours({ enabled: false })]);
    r.agy.version = '1.5.30';
    await plugin.beforeChat();
    expect(r.agy.listed).toEqual([other, ours()]);
    expect(r.installs()).toBe(0);
    expect(r.state()).toEqual({ accepted: true, version: REPORTER_VERSION });
  });

  it('an older Antigravity is asked to update itself, and gets the plugin in the same check once it has', async () => {
    const r = rig([], { agyVersion: '1.5.29' });
    r.agy.updateTo = '1.6.0';
    await r.chat();
    expect(r.calls).toEqual(['--version', '--help', 'update', '--version', 'list', 'install']);
    expect(r.state()).toEqual({ accepted: true, version: REPORTER_VERSION });
  });

  it('an update that fails or changes nothing is asked once per app run, and the plugin stays out', async () => {
    for (const fails of [true, false]) {
      const r = rig([], { agyVersion: '1.5.29' });
      if (fails) r.agy.updateCode = 1;
      const plugin = await r.chat();
      await plugin.beforeChat();
      expect(await plugin.install()).toEqual({ ok: false, reason: 'old-antigravity' });
      expect(r.count('update')).toBe(1);
      expect(r.installs()).toBe(0);
    }
  });

  it('runs `agy update` only when that Antigravity\'s own help lists it; otherwise it says plainly that it needs updating', async () => {
    const r = rig([], { agyVersion: '1.5.20' });
    r.agy.helpListsUpdate = false;
    r.agy.updateTo = '1.6.0';
    const plugin = await r.chat();
    expect(r.count('--help')).toBe(1);
    expect(r.count('update')).toBe(0);
    expect(r.installs()).toBe(0);
    expect(await plugin.status()).toMatchObject({ oldAntigravity: '1.5.20' });
    expect(await plugin.status()).not.toHaveProperty('updatesOff');
  });

  it('a new enough Antigravity says nothing about its version', async () => {
    const r = rig([ours()]);
    expect(await (await r.chat()).status()).toEqual({ accepted: true, installed: true, enabled: true });
  });

  it('never asks for an update where the person switched Antigravity\'s updates off', async () => {
    for (const value of ['true', '1']) {
      const r = rig([], { agyVersion: '1.5.29', env: { AGY_CLI_DISABLE_AUTO_UPDATE: value } });
      r.agy.updateTo = '1.6.0';
      const plugin = await r.chat();
      expect(r.count('update')).toBe(0);
      expect(r.installs()).toBe(0);
      // Settings then names the switch instead of promising an update that will not come.
      expect(await plugin.status()).toMatchObject({ oldAntigravity: '1.5.29', updatesOff: true });
    }
  });

  it('a new enough Antigravity is never asked to update', async () => {
    const r = rig();
    await r.chat();
    expect(r.count('update')).toBe(0);
  });

  it('a copy the person had switched off stays off when Antigravity is updated', async () => {
    const r = rig([ours({ enabled: false })], { agyVersion: '1.5.29' });
    await r.chat();
    r.agy.version = '1.5.32';
    await r.chat();
    expect(r.ours()!.enabled).toBe(false);
    expect(r.count('enable')).toBe(0);
  });

  it('replaces an older copy, and leaves a newer one (another YouCoded on this computer) alone', async () => {
    const old = rig([ours({ version: '0.9.0' })]);
    await old.chat();
    expect(old.installs()).toBe(1);
    const newer = rig([ours({ version: '99.0.0' })]);
    await newer.chat();
    expect(newer.installs()).toBe(0);
  });

  it('never turns it back on, or updates it, after the person disabled it', async () => {
    const r = rig([ours({ enabled: false, version: '0.9.0' })]);
    await r.chat();
    await r.chat();
    expect(r.installs() + r.count('enable')).toBe(0);
  });

  it('never puts it back after the person removed it', async () => {
    const r = rig();
    await r.chat();
    r.agy.listed = [];
    await r.chat();
    await r.chat();
    expect(r.installs()).toBe(1);
    expect(r.state()).toMatchObject({ removed: true });
  });

  it('can be removed from the app, stays out, and can be installed again', async () => {
    const r = rig([other]);
    const plugin = await r.chat();
    expect(await plugin.status()).toEqual({ accepted: true, installed: true, enabled: true });
    expect(await plugin.remove()).toEqual({ ok: true });
    expect(await plugin.status()).toEqual({ accepted: true, installed: false, enabled: false });
    expect(r.agy.listed).toEqual([other]);
    await plugin.beforeChat();
    await r.chat();
    expect(r.installs()).toBe(1);
    expect(await plugin.install()).toEqual({ ok: true });
    expect(await plugin.status()).toEqual({ accepted: true, installed: true, enabled: true });
    await r.chat();
    expect(r.state()).toEqual({ accepted: true, version: REPORTER_VERSION });
  });

  it.each([['nothing was installed yet', []], ['a copy we have no note of is there', [ours()]]])('stays out after the person removed it, also when %s', async (_name, listed) => {
    const r = rig(listed);
    const plugin = r.app();
    await plugin.accept();
    expect(await plugin.remove()).toEqual({ ok: true });
    await plugin.beforeChat();
    await r.chat();
    expect(r.installs()).toBe(0);
    expect(r.agy.listed).toEqual([]);
  });

  it('a Remove pressed while an install runs removes it when that finishes, and it stays out', async () => {
    const r = rig();
    const plugin = r.app();
    await plugin.accept();
    let removed!: ReturnType<typeof plugin.remove>;
    r.agy.whileInstalling = async () => { removed = plugin.remove(); };
    await plugin.beforeChat();
    expect(await removed).toEqual({ ok: true });
    expect(r.agy.listed).toEqual([]);
    await r.chat();
    expect(r.installs()).toBe(1);
  });

  it('the notice is needed until it is accepted, also in the next run of the app, and needs no Antigravity to say so', async () => {
    const r = rig();
    expect(await r.app().notice()).toEqual({ needed: true, plugin: true });
    await r.app().accept();
    expect(await r.app().notice()).toEqual({ needed: false, plugin: true });
    expect(r.calls).toEqual([]);
  });

  it('a state file that cannot be read for a moment is never written over, so a removed plugin stays removed', async () => {
    const r = rig();
    await (await r.chat()).remove();
    const kept = r.state();
    const plugin = r.app();
    const reading = vi.spyOn(fs.promises, 'readFile').mockRejectedValue(Object.assign(new Error('EIO: i/o error'), { code: 'EIO' }));
    try {
      expect((await plugin.notice()).needed).toBe(true);
      await expect(plugin.accept()).rejects.toThrow('EIO');
    } finally { reading.mockRestore(); }
    expect(r.state()).toEqual(kept);
    await plugin.accept(); // one failed save does not block the next
    await plugin.beforeChat();
    expect(r.installs()).toBe(1); // the first chat's own; none after Remove
  });

  it('a removed plugin stays removed when the state file becomes unreadable during the check, which is then done at the next chat', async () => {
    const r = rig();
    await (await r.chat()).remove();
    const plugin = r.app();
    let reading: { mockRestore(): void } | undefined;
    r.agy.whileListing = async () => { reading ??= vi.spyOn(fs.promises, 'readFile').mockRejectedValue(Object.assign(new Error('EIO: i/o error'), { code: 'EIO' })); };
    try { await plugin.beforeChat(); } finally { reading?.mockRestore(); }
    expect(r.installs()).toBe(1); // the first chat's own
    expect(r.logs).toHaveLength(1);
    await plugin.beforeChat();
    expect(r.count('list')).toBeGreaterThan(2);
    expect(r.installs()).toBe(1);
    expect(r.ours()).toBeUndefined();
  });

  it('a garbled state file counts as never asked', async () => {
    const r = rig();
    fs.mkdirSync(r.yc, { recursive: true });
    fs.writeFileSync(path.join(r.yc, REPORTER_STATE_FILE), '{"accepted":tr');
    expect((await r.app().notice()).needed).toBe(true);
    await r.app().accept();
    expect(r.state()).toEqual({ accepted: true });
  });

  it('on Windows the status asks Antigravity, as elsewhere', async () => {
    const r = rig([], { platform: 'win32' });
    const status = await r.app().status();
    expect(status.notHere).toBeUndefined();
    expect(status).toMatchObject({ installed: false });
  });

  it('a removed plugin does not bring the notice back', async () => {
    const r = rig();
    const plugin = await r.chat();
    await plugin.remove();
    expect((await r.app().notice()).needed).toBe(false);
  });

  it('on Windows the notice names the plugin, and accepting it there is consent to one', async () => {
    const r = rig([], { platform: 'win32' });
    const plugin = r.app();
    expect(await plugin.notice()).toEqual({ needed: true, plugin: true });
    await plugin.accept();
    expect(await plugin.notice()).toEqual({ needed: false, plugin: true });
    expect(r.state()).toEqual({ accepted: true });
  });

  it('on Windows, an earlier acceptance of the notice without the plugin asks again, now naming it, and only once', async () => {
    const r = rig([], { platform: 'win32' });
    fs.mkdirSync(r.yc, { recursive: true });
    fs.writeFileSync(path.join(r.yc, REPORTER_STATE_FILE), JSON.stringify({ acceptedWithoutPlugin: true }));
    const plugin = r.app();
    expect(await plugin.notice()).toEqual({ needed: true, plugin: true });
    await plugin.accept();
    expect(await plugin.notice()).toEqual({ needed: false, plugin: true });
    expect(await r.app().notice()).toEqual({ needed: false, plugin: true }); // a fresh app run does not ask again either
  });

  it('installing from the app also switches a disabled copy on', async () => {
    const r = rig([ours({ enabled: false })]);
    const plugin = await r.chat();
    expect(await plugin.install()).toEqual({ ok: true });
    expect(r.ours()!.enabled).toBe(true);
  });

  it('says it does not know, rather than "not installed", when Antigravity cannot be asked', async () => {
    const r = rig();
    r.agy.listAnswer = 'oops';
    expect(await r.app().status()).toEqual({ accepted: false, installed: null, enabled: null });
    expect(await r.app(async () => null).status()).toEqual({ accepted: false, installed: null, enabled: null });
    expect(await r.app().remove()).toMatchObject({ ok: false, reason: 'failed' });
    expect(r.state()).toBeNull();
  });

  it.each([['not JSON', 'oops'], ['another shape', '{}']])('changes nothing when the list cannot be read (%s), and asks again at the next chat', async (_name, answer) => {
    const r = rig();
    r.agy.listAnswer = answer;
    const plugin = await r.chat();
    expect(r.installs()).toBe(0);
    expect(r.state()).toEqual({ accepted: true });
    r.agy.listAnswer = undefined;
    await plugin.beforeChat();
    expect(r.installs()).toBe(1);
  });

  it('a failed install is not remembered as installed', async () => {
    const r = rig();
    r.agy.installCode = 1;
    await r.chat();
    expect(r.state()).toEqual({ accepted: true });
    expect(r.logs).toHaveLength(1);
  });

  it('does not hold a chat back when agy does not answer', async () => {
    const plugin = rig().app(() => new Promise(() => undefined));
    await plugin.accept();
    await plugin.beforeChat(1);
  });

  it('refuses the real home in a test', async () => {
    const calls: unknown[] = [];
    const plugin = new AgyReporterPlugin({ resolveAgy: async () => '/bin/agy', youcodedDir: rig().yc, homeDir: os.userInfo().homedir, platform: 'linux', run: async (...a) => { calls.push(a); return { code: 0, stdout: '[]', stderr: '' }; } });
    await plugin.accept();
    await plugin.beforeChat();
    await plugin.install(); await plugin.remove(); await plugin.status();
    expect(calls).toEqual([]);
  });
});

describe('the plugin\'s files', () => {
  it('a changed file needs a new version, or installed copies stay old', () => {
    // When this fails: raise REPORTER_VERSION, then put the new version and hash here.
    const hash = createHash('sha256').update(JSON.stringify([reporterFiles('linux'), reporterFiles('win32')])).digest('hex').slice(0, 16);
    expect({ version: REPORTER_VERSION, hash }).toEqual({ version: '1.0.1', hash: '46ed12eae4242e17' });
  });

  it.each(['linux', 'darwin', 'win32'] as const)('%s: runs nothing before a tool, so it can never refuse or delay one', (platform) => {
    expect(Object.keys(JSON.parse(reporterFiles(platform)['hooks.json']).youcoded)).toEqual(['PostToolUse', 'Stop']);
  });
});

describe('runAgyPlugin', () => {
  it('runs one command at a time, in order', async () => {
    const dir = tempDir();
    dirs.push(dir);
    const log = path.join(dir, 'log');
    // WHY arguments: a path pasted into the script's own text is code built from data (CodeQL js/bad-code-sanitization).
    const script = "const fs=require('fs');const [,log,name]=process.argv;fs.appendFileSync(log,name+'+');setImmediate(()=>fs.appendFileSync(log,name+'-'))";
    const step = (name: string) => runAgyPlugin(process.execPath, ['-e', script, log, name], process.env, dir, 20_000);
    await Promise.all([step('a'), step('b'), step('c')]);
    expect(fs.readFileSync(log, 'utf8')).toBe('a+a-b+b-c+c-');
  });
});
