// Pins the Sync wizard's setup contract (prereq detection, rclone remote naming, private-repo-only
// adoption, repo-name validation) because these run real CLIs for non-technical users and guard their data.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

type Reply = { code?: number | string; stdout?: string; stderr?: string };
const calls: { cmd: string; args: string[]; opts: any }[] = [];
let responder: (cmd: string, args: string[]) => Reply = () => ({ code: 0 });

vi.mock('child_process', () => {
  const execFile = (cmd: string, args: string[], opts: any, cb: any) => {
    calls.push({ cmd, args, opts });
    const r = responder(cmd, args);
    if ((r.code ?? 0) === 0) cb(null, { stdout: r.stdout ?? '', stderr: r.stderr ?? '' });
    else cb(Object.assign(new Error(r.stderr || 'fail'), { code: r.code, stdout: r.stdout, stderr: r.stderr }));
  };
  return { execFile, default: { execFile } };
});

const statSync = vi.fn();
vi.mock('fs', () => ({ default: { statSync: (p: string) => statSync(p) }, statSync: (p: string) => statSync(p) }));

import {
  checkSyncPrereqs, checkGdriveRemote, authGdrive, authGithub, createGithubRepo, installRclone,
} from '../src/main/sync-setup-handlers';

const FIND = /^(which|where)$/;
const ok = (stdout = ''): Reply => ({ code: 0, stdout });
const fail = (stderr = 'x', code: number | string = 1): Reply => ({ code, stderr });

beforeEach(() => { calls.length = 0; statSync.mockReset(); responder = () => ok(); });
afterEach(() => vi.restoreAllMocks());

describe('checkSyncPrereqs', () => {
  it('drive: not installed -> no remote probing', async () => {
    responder = (cmd) => (FIND.test(cmd) ? fail() : ok());
    const r = await checkSyncPrereqs('drive');
    expect(r.rcloneInstalled).toBe(false);
    expect(r.gdriveConfigured).toBe(false);
    expect(calls.some(c => c.cmd === 'rclone')).toBe(false);
  });

  it('drive: picks the first remote of type drive, skipping others', async () => {
    responder = (cmd, args) => {
      if (FIND.test(cmd)) return ok('/usr/bin/rclone\n');
      if (args[0] === 'listremotes') return ok('s3:\nmydrive:\nother:\n');
      if (args[2] === 's3') return ok('type = s3');
      if (args[2] === 'mydrive') return ok('type = drive');
      return ok('type = drive');
    };
    const r = await checkSyncPrereqs('drive');
    expect(r).toMatchObject({ rcloneInstalled: true, gdriveConfigured: true, gdriveRemoteName: 'mydrive' });
    // stops after the match
    expect(calls.some(c => c.args[2] === 'other')).toBe(false);
  });

  it('drive: installed but listremotes fails -> not configured', async () => {
    responder = (cmd, args) => (FIND.test(cmd) ? ok('/x') : args[0] === 'listremotes' ? fail() : ok());
    const r = await checkSyncPrereqs('drive');
    expect(r.rcloneInstalled).toBe(true);
    expect(r.gdriveConfigured).toBe(false);
    expect(r.gdriveRemoteName).toBeNull();
  });

  it('github: reports installed, authenticated and username', async () => {
    responder = (cmd, args) => {
      if (FIND.test(cmd)) return ok('/usr/bin/gh\n');
      if (args[0] === 'auth') return ok();
      if (args[0] === 'api') return ok('octo\n');
      return ok();
    };
    expect(await checkSyncPrereqs('github')).toMatchObject({ ghInstalled: true, ghAuthenticated: true, ghUsername: 'octo' });
  });

  it('github: installed but not signed in -> no username lookup', async () => {
    responder = (cmd, args) => (FIND.test(cmd) ? ok('/x') : args[0] === 'auth' ? fail('not logged in') : ok('nope'));
    const r = await checkSyncPrereqs('github');
    expect(r).toMatchObject({ ghInstalled: true, ghAuthenticated: false, ghUsername: null });
    expect(calls.some(c => c.args[0] === 'api')).toBe(false);
  });

  it('github: blank username output stays null', async () => {
    responder = (cmd, args) => (FIND.test(cmd) ? ok('/x') : args[0] === 'api' ? ok('  \n') : ok());
    expect((await checkSyncPrereqs('github')).ghUsername).toBeNull();
  });

  it('icloud: returns YouCoded subfolder of first existing directory', async () => {
    statSync.mockImplementation((p: string) => {
      if (p.endsWith('iCloudDrive')) return { isDirectory: () => true };
      throw new Error('ENOENT');
    });
    const r = await checkSyncPrereqs('icloud');
    expect(r.icloudPath).toMatch(/iCloudDrive[\\/]YouCoded$/);
  });

  it('icloud: ignores a file at a candidate path and null when none', async () => {
    statSync.mockReturnValue({ isDirectory: () => false });
    expect((await checkSyncPrereqs('icloud')).icloudPath).toBeNull();
  });

  it('only runs probes for the requested backend', async () => {
    await checkSyncPrereqs('icloud');
    expect(calls).toHaveLength(0);
  });
});

describe('checkGdriveRemote', () => {
  it('returns unconfigured when listremotes fails or no drive type', async () => {
    responder = () => fail();
    expect(await checkGdriveRemote()).toEqual({ configured: false, remoteName: null });
    responder = (_c, a) => (a[0] === 'listremotes' ? ok('a:\n') : ok('type = s3'));
    expect(await checkGdriveRemote()).toEqual({ configured: false, remoteName: null });
  });
  it('finds the drive remote', async () => {
    responder = (_c, a) => (a[0] === 'listremotes' ? ok('a:\nb:\n') : ok(a[2] === 'b' ? 'type = drive' : 'type = s3'));
    expect(await checkGdriveRemote()).toEqual({ configured: true, remoteName: 'b' });
  });
});

describe('authGdrive', () => {
  const driveWorld = (existing: string, createReply: Reply = ok(), saved = true) => (cmd: string, args: string[]) => {
    // After creation, the new remote shows up in listremotes (as real rclone would).
    if (args[0] === 'listremotes') {
      const made = calls.find(c => c.args[1] === 'create');
      return ok(existing + (made && saved ? `${made.args[2]}:\n` : ''));
    }
    if (args[0] === 'config' && args[1] === 'create') return createReply;
    if (args[0] === 'config' && args[1] === 'show') return ok(saved && args[2] === created() ? 'type = drive' : '');
    return ok();
  };
  const created = () => calls.find(c => c.args[1] === 'create')!.args[2];

  it('uses "gdrive" when free, and a long timeout for the OAuth step', async () => {
    responder = driveWorld('');
    const r = await authGdrive();
    expect(r).toEqual({ success: true, remoteName: 'gdrive' });
    expect(calls.find(c => c.args[1] === 'create')!.opts.timeout).toBe(300_000);
  });

  it('never clobbers existing remotes: skips to the next free number', async () => {
    responder = driveWorld('gdrive:\ngdrive2:\n');
    const r = await authGdrive();
    expect(created()).toBe('gdrive3');
    expect(r.remoteName).toBe('gdrive3');
  });

  it('surfaces rclone stderr, or a default message when empty', async () => {
    responder = driveWorld('', fail('boom'));
    expect(await authGdrive()).toMatchObject({ success: false, error: 'boom' });
    responder = driveWorld('', { code: 1, stderr: '' });
    const r = await authGdrive();
    expect(r.success).toBe(false);
    expect(r.error).toBeTruthy();
  });

  it('fails if the remote did not persist after sign-in', async () => {
    responder = driveWorld('', ok(), false);
    const r = await authGdrive();
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/not saved/);
  });
});

describe('authGithub', () => {
  it('returns username on success; null username if lookup fails', async () => {
    responder = (_c, a) => (a[0] === 'auth' ? ok() : ok('octo\n'));
    expect(await authGithub()).toEqual({ success: true, username: 'octo' });
    responder = (_c, a) => (a[0] === 'auth' ? ok() : fail());
    expect(await authGithub()).toEqual({ success: true, username: null });
  });
  it('reports failure with stderr', async () => {
    responder = () => fail('denied');
    expect(await authGithub()).toEqual({ success: false, username: null, error: 'denied' });
  });
});

describe('createGithubRepo', () => {
  it.each(['', 'a b', 'a/b', 'a;rm', '../x', 'x'.repeat(101), 'naïve'])('rejects invalid name %j without running anything', async (name) => {
    const r = await createGithubRepo(name);
    expect(r).toEqual({ success: false, repoUrl: null, error: 'Invalid repository name' });
    expect(calls).toHaveLength(0);
  });

  it('accepts a 100-char name with dots, dashes, underscores', async () => {
    responder = (_c, a) => (a[0] === 'api' ? ok('octo') : ok());
    const name = 'a.b_c-' + 'x'.repeat(94);
    expect((await createGithubRepo(name)).success).toBe(true);
  });

  it('requires sign-in', async () => {
    responder = () => fail();
    expect(await createGithubRepo('r')).toMatchObject({ success: false, error: 'Not signed in to GitHub' });
    responder = () => ok('  ');
    expect(await createGithubRepo('r')).toMatchObject({ success: false, error: 'Not signed in to GitHub' });
  });

  it('creates a PRIVATE repo under the signed-in user', async () => {
    responder = (_c, a) => (a[0] === 'api' ? ok('octo\n') : ok());
    const r = await createGithubRepo('sync');
    expect(r).toEqual({ success: true, repoUrl: 'https://github.com/octo/sync' });
    const create = calls.find(c => c.args[0] === 'repo')!;
    expect(create.args).toContain('octo/sync');
    expect(create.args).toContain('--private');
    expect(create.args).not.toContain('--public');
  });

  const existsWorld = (priv: Reply) => (_c: string, a: string[]) => {
    if (a[0] === 'repo') return fail('GraphQL: Name already exists on this account');
    if (a[1] === 'user') return ok('octo');
    return priv;
  };

  it('adopts an existing repo only when it is private', async () => {
    responder = existsWorld(ok('true\n'));
    expect(await createGithubRepo('sync')).toEqual({ success: true, repoUrl: 'https://github.com/octo/sync' });
  });

  it('refuses an existing public repo (would leak synced chats)', async () => {
    responder = existsWorld(ok('false'));
    const r = await createGithubRepo('sync');
    expect(r.success).toBe(false);
    expect(r.repoUrl).toBeNull();
    expect(r.error).toMatch(/not private/);
  });

  it('refuses an existing repo when visibility cannot be determined', async () => {
    responder = existsWorld(fail('403'));
    expect((await createGithubRepo('sync')).success).toBe(false);
  });

  it('passes through other create errors', async () => {
    responder = (_c, a) => (a[0] === 'repo' ? fail('rate limited') : ok('octo'));
    expect(await createGithubRepo('sync')).toEqual({ success: false, repoUrl: null, error: 'rate limited' });
  });
});

describe('installRclone (non-Windows)', () => {
  const setPlatform = (p: string) => vi.spyOn(process, 'platform', 'get').mockReturnValue(p as NodeJS.Platform);

  it('darwin uses brew; success only if rclone is then on PATH', async () => {
    setPlatform('darwin');
    responder = (cmd) => (cmd === 'which' ? ok('/opt/rclone') : ok());
    expect(await installRclone()).toEqual({ success: true });
    expect(calls[0]).toMatchObject({ cmd: 'brew', args: ['install', 'rclone'] });
    expect(calls[0].opts.timeout).toBe(300_000);
  });

  it('linux uses bash install script', async () => {
    setPlatform('linux');
    responder = (cmd) => (cmd === 'which' ? ok('/x') : ok());
    await installRclone();
    expect(calls[0].cmd).toBe('bash');
  });

  it('install error returns stderr', async () => {
    setPlatform('darwin');
    responder = () => fail('no brew');
    expect(await installRclone()).toEqual({ success: false, error: 'no brew' });
  });

  it('install ok but binary missing -> restart hint', async () => {
    setPlatform('darwin');
    responder = (cmd) => (cmd === 'which' ? fail() : ok());
    const r = await installRclone();
    expect(r.success).toBe(false);
    expect(r.error).toMatch(/restart/i);
  });
});
