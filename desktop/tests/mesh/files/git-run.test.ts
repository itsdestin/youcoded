// The carrier must not be able to start a program because of anything in a repository's config or a user's environment (design 5.7 "Bounds",
// threat model G-12): each key is planted, each is tried, and a marker file proves nothing ran.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { describe, expect, it } from 'vitest';
import { CarrierGit, writeHardenedAttributes, NEUTRALISED_KEYS, parseGitVersion, versionAtLeast, MIN_GIT_VERSION, noteGitVersion } from '../../../src/main/mesh/files/git-run';
import { tmp } from '../helpers';

const plain = (cwd: string, args: string[], env: Record<string, string> = {}): string => execFileSync('git', args, { cwd, env: { PATH: process.env.PATH!, HOME: process.env.HOME!, GIT_CONFIG_GLOBAL: '/dev/null', ...env }, encoding: 'utf8' });

describe('carrier git calls start no program', () => {
  it('planted config keys, a hooks folder and environment variables run nothing', async () => {
    const dir = tmp('gitrun-'); const marker = path.join(dir, 'RAN');
    const hook = path.join(dir, 'hook.sh'); fs.writeFileSync(hook, `#!/bin/sh\necho "$0" >> "${marker}"\nexit 0\n`, { mode: 0o755 });
    plain(dir, ['init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n'); plain(dir, ['add', 'a.txt']); plain(dir, ['-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-qm', 'one']);
    // every program-starting setting git knows, pointing at the hook
    const cfg: Array<[string, string]> = [
      ['core.fsmonitor', hook], ['core.pager', hook], ['core.editor', hook], ['core.askPass', hook], ['core.sshCommand', hook], ['diff.external', hook],
      ['core.attributesFile', hook], ['core.hooksPath', path.join(dir, 'hooks')], ['merge.evil.driver', `${hook} %O %A %B`], ['filter.evil.clean', hook], ['filter.evil.smudge', hook],
      ['diff.evil.textconv', hook], ['gc.auto', '1'], ['credential.helper', `!${hook}`], ['url.file:///nowhere/.insteadOf', 'file://'], ['protocol.ext.allow', 'always'],
    ];
    for (const [k, v] of cfg) plain(dir, ['config', k, v]);
    fs.mkdirSync(path.join(dir, 'hooks')); for (const h of ['pre-commit', 'post-commit', 'post-checkout', 'post-merge', 'reference-transaction', 'pre-auto-gc', 'post-index-change']) fs.copyFileSync(hook, path.join(dir, 'hooks', h));
    fs.writeFileSync(path.join(dir, '.gitattributes'), '* merge=evil filter=evil diff=evil\n');
    // the same config, now through every git call the carrier makes
    await writeHardenedAttributes(path.join(dir, '.git')); // what the carrier does to every hidden history it uses (a crafted .gitattributes must not be able to name a filter)
    const g = new CarrierGit({ gitDir: path.join(dir, '.git'), cwd: dir });
    const env = { GIT_EXTERNAL_DIFF: hook, GIT_SSH_COMMAND: hook, GIT_PAGER: hook, GIT_EDITOR: hook, GIT_ASKPASS: hook, GIT_CONFIG_GLOBAL: hook };
    const saved = { ...process.env }; Object.assign(process.env, env);
    try {
      const chk = (what: string): void => { if (fs.existsSync(marker)) throw new Error(`a planted program ran during: ${what}: ${fs.readFileSync(marker, 'utf8')}`); };
      await g.run(['status', '--porcelain']); chk('status');
      await g.run(['diff-tree', '-r', '--raw', '-z', 'HEAD', 'HEAD']); chk('diff-tree');
      await g.run(['log', '-1', '--format=%an']); chk('log');
      await g.run(['ls-tree', '-r', '-l', '-z', 'HEAD']); chk('ls-tree');
      await g.run(['read-tree', 'HEAD']); chk('read-tree');
      await g.run(['write-tree']); chk('write-tree');
      await g.run(['hash-object', '-w', '--stdin'], { input: 'x' }); chk('hash-object');
      await g.run(['commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'm'], { env: { GIT_AUTHOR_NAME: 'a', GIT_AUTHOR_EMAIL: 'a@a', GIT_COMMITTER_NAME: 'a', GIT_COMMITTER_EMAIL: 'a@a' } }); chk('commit-tree');
      await g.run(['bundle', 'create', '--quiet', path.join(dir, 'b.bundle'), 'refs/heads/main']); chk('bundle');
      await g.run(['merge-file', '-p', path.join(dir, 'a.txt'), path.join(dir, 'a.txt'), path.join(dir, 'a.txt')], { ok: true }); chk('merge-file');
      await g.run(['fetch', '--quiet', path.join(dir, 'b.bundle'), '+refs/heads/main:refs/x/y'], { ok: true }); chk('fetch');
      await g.run(['fetch', '--quiet', path.join(dir, '.git'), '+refs/heads/main:refs/w/v'], { ok: true }); chk('fetch from a folder');
      await g.run(['update-ref', 'refs/heads/other', 'HEAD']); chk('update-ref');
      await g.run(['update-index', '--skip-worktree', 'a.txt']); chk('update-index');
    } finally { Object.assign(process.env, saved); for (const k of Object.keys(env)) if (!(k in saved)) delete process.env[k]; }
    expect(fs.existsSync(marker), 'a planted program ran').toBe(false);
  });
  it('control: the same planted hook DOES run for a plain git call (so the test can fail)', () => {
    const dir = tmp('gitrun2-'); const marker = path.join(dir, 'RAN');
    const hook = path.join(dir, 'hook.sh'); fs.writeFileSync(hook, `#!/bin/sh\necho x >> "${marker}"\n`, { mode: 0o755 });
    plain(dir, ['init', '-q', '-b', 'main']); fs.mkdirSync(path.join(dir, '.git', 'hooks'), { recursive: true });
    fs.copyFileSync(hook, path.join(dir, '.git', 'hooks', 'pre-commit'));
    fs.writeFileSync(path.join(dir, 'a'), 'x'); plain(dir, ['add', 'a']); plain(dir, ['-c', 'user.name=x', '-c', 'user.email=x@x', 'commit', '-qm', 'one']);
    expect(fs.existsSync(marker)).toBe(true);
  });
  it('every key on the neutralised list is on the command line of every call', () => {
    const full = CarrierGit.fullArgs(['status']).join(' ');
    for (const k of NEUTRALISED_KEYS) expect(full, k).toContain(`${k}=`);
    expect(CarrierGit.fullArgs(['status']).at(-1)).toBe('status');
  });
  it('a hostile user environment does not reach git, and the user\'s own config is not read', async () => {
    const dir = tmp('gitrun3-'); plain(dir, ['init', '-q', '-b', 'main']);
    const g = new CarrierGit({ gitDir: path.join(dir, '.git'), cwd: dir });
    const global = path.join(dir, 'global'); fs.writeFileSync(global, '[alias]\n\tzz = status\n');
    const saved = process.env.GIT_CONFIG_GLOBAL; process.env.GIT_CONFIG_GLOBAL = global;
    try { expect((await g.run(['zz'], { ok: true })).code).not.toBe(0); } finally { if (saved === undefined) delete process.env.GIT_CONFIG_GLOBAL; else process.env.GIT_CONFIG_GLOBAL = saved; }
  });
  it('a stuck git is killed at the time limit', async () => {
    const dir = tmp('gitrun4-'); plain(dir, ['init', '-q', '-b', 'main']);
    const g = new CarrierGit({ gitDir: path.join(dir, '.git'), cwd: dir, timeoutMs: 300 });
    // `hash-object --stdin` waits for input that never comes (stdin is left open by a caller that never ends it: simulated by a long input stream is not possible, so ask for a huge cat-file wait)
    const r = await g.run(['cat-file', '--batch'], { ok: true, input: '', timeoutMs: 5000 });
    expect(r.code).toBe(0); // returns at once with empty input: the limit is exercised below
    const t0 = performance.now();
    const slow = await new CarrierGit({ gitDir: path.join(dir, '.git'), cwd: dir }).run(['-c', 'alias.s=!sleep 5', 's'], { ok: true, timeoutMs: 300 });
    expect(performance.now() - t0).toBeLessThan(3000); expect(slow.code).not.toBe(0);
  });
});

describe('git version gate', () => {
  it('parses versions', () => {
    expect(parseGitVersion('git version 2.56.0')).toEqual([2, 56, 0]);
    expect(parseGitVersion('git version 2.43.0.windows.1')).toEqual([2, 43, 0]);
    expect(parseGitVersion('nonsense')).toBeNull();
  });
  it('the git that supported systems ship is enough: Ubuntu 22.04, Debian 12, macOS', () => {
    for (const has of ['git version 2.34.1', 'git version 2.39.5', 'git version 2.39.5 (Apple Git-154)', 'git version 2.43.0', 'git version 2.56.0']) expect(versionAtLeast(parseGitVersion(has)!, MIN_GIT_VERSION), has).toBe(true);
    for (const has of ['git version 2.33.9', 'git version 2.30.2', 'git version 1.99.99']) expect(versionAtLeast(parseGitVersion(has)!, MIN_GIT_VERSION), has).toBe(false);
  });
});

describe('what the carrier never calls', () => {
  it('no source file in the carrier runs git merge, submodule, lfs or gc', () => {
    const dir = path.join(__dirname, '..', '..', '..', 'src', 'main', 'mesh', 'files');
    for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.ts'))) {
      const src = fs.readFileSync(path.join(dir, f), 'utf8');
      expect(src, f).not.toMatch(/\[\s*'(merge|submodule|lfs|gc|pull|checkout|reset|clean|stash|rebase)'/);
    }
    void os;
  });
});

describe('phone runtime variables reach the carrier git (A6)', () => {
  it('are passed only when the phone app marks the runtime, and only the named ones', () => {
    expect(CarrierGit.phoneRuntimeEnv({ GIT_EXEC_PATH: '/x', GIT_EXTERNAL_DIFF: '/evil' })).toEqual({});
    expect(CarrierGit.phoneRuntimeEnv({ YOUCODED_ETC: '/e', GIT_EXEC_PATH: '/x', GIT_TEMPLATE_DIR: '/t', GIT_EXTERNAL_DIFF: '/evil', GIT_SSH_COMMAND: '/evil' }))
      .toEqual({ YOUCODED_ETC: '/e', GIT_EXEC_PATH: '/x', GIT_TEMPLATE_DIR: '/t' });
  });
  it('a real git call sees GIT_EXEC_PATH when the phone marker is set', async () => {
    const dir = tmp('gitrun-phone-'); const saved = { e: process.env.YOUCODED_ETC, x: process.env.GIT_EXEC_PATH };
    try {
      process.env.YOUCODED_ETC = dir; process.env.GIT_EXEC_PATH = dir;
      expect(await new CarrierGit({ gitDir: path.join(dir, 'no'), cwd: dir }).out(['--exec-path'])).toBe(dir);
    } finally { for (const [k, v] of [['YOUCODED_ETC', saved.e], ['GIT_EXEC_PATH', saved.x]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
  });
});

describe('a git from before core.fsync', () => {
  it('is told to flush new objects by the old name, and a newer one is not', () => {
    noteGitVersion([2, 34, 1]);
    expect(CarrierGit.fullArgs(['add'])).toContain('core.fsyncObjectFiles=true');
    noteGitVersion([2, 36, 0]);
    expect(CarrierGit.fullArgs(['add'])).not.toContain('core.fsyncObjectFiles=true');
  });
});
