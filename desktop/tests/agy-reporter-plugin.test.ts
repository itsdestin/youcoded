import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AgyReporterPlugin, REPORTER_PLUGIN, REPORTER_STATE_FILE, REPORTER_VERSION, reporterFiles } from '../src/main/agy/reporter-plugin';
import { runAgyPlugin, type AgyRunner } from '../src/main/agy/plugin-runner';
import { removeDir, tempDir } from './helpers/agy-reports';

// Installing the reporter plugin. `agy` is a function here; its answers are the ones measured on agy 1.5.32 (`plugin list --json`).
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) removeDir(d); });

interface Listed { name: string; enabled: boolean; version: string }
function rig(listed: Listed[] = []) {
  const home = tempDir();
  dirs.push(home);
  const calls: string[][] = [];
  const agy = { listed, listAnswer: undefined as string | undefined, installCode: 0, staged: {} as Record<string, string>, homes: new Set<string | undefined>() };
  const run: AgyRunner = async (_program, args, env) => {
    calls.push(args.slice(0, 2));
    agy.homes.add(env.HOME);
    if (args[1] === 'list') return { code: 0, stdout: agy.listAnswer ?? JSON.stringify(agy.listed), stderr: '' };
    for (const name of fs.readdirSync(args[2])) agy.staged[name] = fs.readFileSync(path.join(args[2], name), 'utf8');
    if (agy.installCode === 0) agy.listed = [{ ...JSON.parse(agy.staged['plugin.json']), enabled: true }];
    return { code: agy.installCode, stdout: '', stderr: agy.installCode ? 'no room' : '' };
  };
  const yc = path.join(home, '.youcoded');
  const logs: string[] = [];
  /** One run of the app. */
  const chat = async (resolveAgy: () => Promise<string | null> = async () => '/bin/agy') => {
    const plugin = new AgyReporterPlugin({ resolveAgy, youcodedDir: yc, homeDir: home, run, parentEnv: { HOME: '/somewhere/else' }, log: (m) => logs.push(m) });
    await plugin.beforeChat();
    return plugin;
  };
  const installs = () => calls.filter((c) => c[1] === 'install').length;
  const state = () => { try { return JSON.parse(fs.readFileSync(path.join(yc, REPORTER_STATE_FILE), 'utf8')); } catch { return null; } };
  return { home, yc, agy, calls, logs, chat, installs, state };
}
const ours = (over: Partial<Listed> = {}): Listed => ({ name: REPORTER_PLUGIN, enabled: true, version: REPORTER_VERSION, ...over });

describe('AgyReporterPlugin', () => {
  it('installs on the first chat, into the given home, asks once per app run and leaves no scratch copy', async () => {
    const r = rig();
    const plugin = await r.chat();
    await plugin.beforeChat();
    expect(r.calls).toEqual([['plugin', 'list'], ['plugin', 'install']]);
    expect(r.agy.staged).toEqual(reporterFiles(process.platform));
    expect([...r.agy.homes]).toEqual([r.home]);
    expect(r.state()).toEqual({ version: REPORTER_VERSION });
    expect(fs.readdirSync(path.join(r.yc, 'agy-import-staging'))).toEqual([]);
    await r.chat();
    expect(r.installs()).toBe(1);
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
    expect(r.installs()).toBe(0);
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

  it.each([['not JSON', 'oops'], ['another shape', '{}']])('changes nothing when the list cannot be read (%s), and asks again at the next chat', async (_name, answer) => {
    const r = rig();
    r.agy.listAnswer = answer;
    const plugin = await r.chat();
    expect(r.installs()).toBe(0);
    expect(r.state()).toBeNull();
    r.agy.listAnswer = undefined;
    await plugin.beforeChat();
    expect(r.installs()).toBe(1);
  });

  it('a failed install is not remembered as installed', async () => {
    const r = rig();
    r.agy.installCode = 1;
    await r.chat();
    expect(r.state()).toBeNull();
    expect(r.logs).toHaveLength(1);
  });

  it('does not hold a chat back when agy does not answer', async () => {
    const r = rig();
    const plugin = new AgyReporterPlugin({ resolveAgy: () => new Promise(() => undefined), youcodedDir: r.yc, homeDir: r.home });
    await plugin.beforeChat(1);
  });

  it('refuses the real home in a test', async () => {
    const calls: unknown[] = [];
    const plugin = new AgyReporterPlugin({ resolveAgy: async () => '/bin/agy', youcodedDir: rig().yc, homeDir: os.userInfo().homedir, run: async (...a) => { calls.push(a); return { code: 0, stdout: '[]', stderr: '' }; } });
    await plugin.beforeChat();
    expect(calls).toEqual([]);
  });
});

describe('the plugin\'s files', () => {
  it('a changed file needs a new version, or installed copies stay old', () => {
    // When this fails: raise REPORTER_VERSION, then put the new version and hash here.
    const hash = createHash('sha256').update(JSON.stringify([reporterFiles('linux'), reporterFiles('win32')])).digest('hex').slice(0, 16);
    expect({ version: REPORTER_VERSION, hash }).toEqual({ version: '1.0.0', hash: '6b53898213e8ca68' });
  });

  it.each(['linux', 'darwin', 'win32'] as const)('%s: listens to the tool and stop events only', (platform) => {
    expect(Object.keys(JSON.parse(reporterFiles(platform)['hooks.json']).youcoded)).toEqual(['PreToolUse', 'PostToolUse', 'Stop']);
  });
});

describe('runAgyPlugin', () => {
  it('runs one command at a time, in order', async () => {
    const dir = tempDir();
    dirs.push(dir);
    const log = path.join(dir, 'log');
    const step = (name: string) => runAgyPlugin(process.execPath, ['-e', `const fs=require('fs');fs.appendFileSync(${JSON.stringify(log)},'${name}+');setImmediate(()=>fs.appendFileSync(${JSON.stringify(log)},'${name}-'))`], process.env, dir, 20_000);
    await Promise.all([step('a'), step('b'), step('c')]);
    expect(fs.readFileSync(log, 'utf8')).toBe('a+a-b+b-c+c-');
  });
});
