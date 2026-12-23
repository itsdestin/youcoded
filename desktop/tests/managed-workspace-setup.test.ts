// The managed development workspace in main. "Setup leaves an existing folder untouched" is a promise about the user's
// disk, so these run against a real temp HOME; `git` and `bash` are stubbed.

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const runs: string[][] = [];
let failOn: string | null = null;

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  return {
    ...actual,
    spawn: (cmd: string, args: string[], opts: any) => {
      runs.push([cmd, ...args]);
      const { EventEmitter } = require('events') as typeof import('events');
      const child: any = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.stdin = { write: () => {}, end: () => {} };
      setTimeout(() => {
        // Match the whole invocation: `setup.sh` is an ARGUMENT to bash, not the
        // command, so matching on cmd alone silently never failed that step.
        if (failOn && [cmd, ...args].some(part => String(part).includes(failOn!))) {
          child.stderr.emit('data', Buffer.from('fatal: could not resolve host: github.com'));
          child.emit('close', 128);
          return;
        }
        // A real clone creates the directory it was told to write.
        if (cmd.includes('git') && args[0] === 'clone') fs.mkdirSync(args[args.length - 1], { recursive: true });
        child.emit('close', 0);
      }, 0);
      return child;
    },
  };
});

// The tools a Windows computer may lack: each test says what is there.
const tools = { git: true, gitInstall: { success: true } as { success: boolean; error?: string }, installs: 0, node: null as string | null, shell: { cmd: '/bin/bash', args: ['-c'], label: 'bash' } };
vi.mock('../src/main/prerequisite-installer', () => ({
  detectGit: async () => ({ installed: tools.git }),
  installGit: async () => { tools.installs++; return tools.gitInstall; },
  nodeRefusal: async () => tools.node,
}));
vi.mock('../src/main/harness/tools/bash', () => ({ detectShell: () => tools.shell, getShell: () => tools.shell }));

let home: string;
let realHome: string | undefined;
let realUserProfile: string | undefined;
let setupManagedWorkspace: typeof import('../src/main/dev-tools')['setupManagedWorkspace'];
let workspaceSetupStatus: typeof import('../src/main/dev-tools')['workspaceSetupStatus'];
let clearWorkspaceSetupStatus: typeof import('../src/main/dev-tools')['clearWorkspaceSetupStatus'];

beforeEach(async () => {
  runs.length = 0;
  failOn = null;
  Object.assign(tools, { git: true, gitInstall: { success: true }, installs: 0, node: null, shell: { cmd: '/bin/bash', args: ['-c'], label: 'bash' } });
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-managed-'));
  // WHY $HOME and not a spy on os.homedir: the module namespace is not configurable
  // under ESM, so vi.spyOn(os, 'homedir') throws. On POSIX os.homedir() reads $HOME,
  // which is the same seam without fighting the loader.
  realHome = process.env.HOME;
  realUserProfile = process.env.USERPROFILE;
  process.env.HOME = home;
  // USERPROFILE too: Windows os.homedir() ignores HOME.
  process.env.USERPROFILE = home;
  vi.resetModules();
  const mod = await import('../src/main/dev-tools');
  setupManagedWorkspace = mod.setupManagedWorkspace;
  workspaceSetupStatus = mod.workspaceSetupStatus;
  clearWorkspaceSetupStatus = mod.clearWorkspaceSetupStatus;
});
afterEach(() => {
  vi.restoreAllMocks();
  if (realHome === undefined) delete process.env.HOME; else process.env.HOME = realHome;
  if (realUserProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = realUserProfile;
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
});

describe('setting up a managed development workspace', () => {
  it('R9: never writes into a folder that is already there', async () => {
    // The promise the screen makes, and the reason this is not the legacy installer:
    // that one cloned into a fixed ~/youcoded-dev and PULLED into it when it
    // recognised the remote.
    const taken = path.join(home, 'YouCoded', 'Development', 'youcoded-workspace');
    fs.mkdirSync(taken, { recursive: true });
    fs.writeFileSync(path.join(taken, 'my-unfinished-work.txt'), 'do not touch');

    const registered: string[] = [];
    const r = await setupManagedWorkspace(p => registered.push(p));

    expect(r.ok).toBe(true);
    expect(r.ok && r.path).not.toBe(taken);
    // The existing folder is byte-for-byte what it was.
    expect(fs.readFileSync(path.join(taken, 'my-unfinished-work.txt'), 'utf8')).toBe('do not touch');
    expect(fs.readdirSync(taken)).toEqual(['my-unfinished-work.txt']);
    expect(registered).toEqual([r.ok ? r.path : '']);
  });

  it('never puts the workspace where sync would upload it', async () => {
    // ~/YouCoded/Projects/* is a synced space and the transport stages with
    // `git add -A`; this tree is ~1GB with nested .git dirs. Landing there would push
    // a gigabyte to the user's backup while the screen says nothing about backup.
    const r = await setupManagedWorkspace(() => {});
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.path.startsWith(path.join(home, 'YouCoded', 'Development'))).toBe(true);
      expect(r.path).not.toContain(path.join('YouCoded', 'Projects'));
    }
  });

  it('keeps the reason the step gave, not just its exit code', async () => {
    failOn = 'git';
    const r = await setupManagedWorkspace(() => {});
    expect(r.ok).toBe(false);
    // "exited with code 128" alone is the one number that says nothing.
    if (!r.ok) expect(r.error).toContain('could not resolve host');
  });

  it('leaves nothing behind when it fails, so trying again starts cleanly', async () => {
    // A half-finished clone must not stay for the next attempt to walk past.
    failOn = 'setup.sh';
    const r = await setupManagedWorkspace(() => {});
    expect(r.ok).toBe(false);
    const devRoot = path.join(home, 'YouCoded', 'Development');
    expect(fs.existsSync(devRoot) ? fs.readdirSync(devRoot) : []).toEqual([]);
  });

  it('a second press joins the run already going instead of cloning again', async () => {
    const first = setupManagedWorkspace(() => {});
    const second = setupManagedWorkspace(() => {});
    expect(await first).toEqual(await second);
    expect(runs.filter(r => r[1] === 'clone')).toHaveLength(1);
  });

  it('an outcome can be forgotten, but a run in flight cannot', async () => {
    // Without this, one failure made the start button unreachable for the session.
    failOn = 'git';
    await setupManagedWorkspace(() => {});
    expect((await workspaceSetupStatus()).state).toBe('failed');
    clearWorkspaceSetupStatus();
    expect((await workspaceSetupStatus()).state).toBe('idle');
  });
});

describe('a computer missing a tool setup needs', () => {
  const cloned = () => runs.filter(r => r[1] === 'clone').length;

  it('installs Git first when there is none', async () => {
    tools.git = false;
    expect((await setupManagedWorkspace(() => {})).ok).toBe(true);
    expect(tools.installs).toBe(1);
    expect(cloned()).toBe(1);
  });

  it.each([
    ['Git cannot be installed', () => { tools.git = false; tools.gitInstall = { success: false, error: 'no network' }; }],
    ['Node cannot be installed', () => { tools.node = 'Node.js is needed to set up YouCoded and couldn\'t be installed: no network'; }],
    ['there is no bash', () => { tools.shell = { cmd: 'powershell.exe', args: ['-Command'], label: 'PowerShell' }; }],
  ])('stops before the 1 GB download when %s', async (_name, arrange) => {
    arrange();
    const r = await setupManagedWorkspace(() => {});
    expect(r).toMatchObject({ ok: false, step: 'tools' });
    expect(cloned()).toBe(0);
    expect(await workspaceSetupStatus()).toMatchObject({ state: 'failed', step: 'tools' });
  });

  // Windows: the Git that is there has its bash beside it, not on PATH.
  it('runs setup with the shell the app found, not a bare "bash"', async () => {
    tools.shell = { cmd: '/opt/Git/bin/bash.exe', args: ['-c'], label: 'bash (Git Bash)' };
    await setupManagedWorkspace(() => {});
    expect(runs.find(r => r[1] === 'setup.sh')?.[0]).toBe('/opt/Git/bin/bash.exe');
  });

  // Windows line endings in setup.sh would stop bash.
  it('downloads the code with its line endings left alone', async () => {
    await setupManagedWorkspace(() => {});
    expect(runs.find(r => r[1] === 'clone')?.slice(2, 4)).toEqual(['-c', 'core.autocrlf=false']);
  });

  it('says whether the download or the setup after it failed', async () => {
    failOn = 'clone';
    expect(await setupManagedWorkspace(() => {})).toMatchObject({ ok: false, step: 'download' });
    clearWorkspaceSetupStatus();
    failOn = 'setup.sh';
    expect(await setupManagedWorkspace(() => {})).toMatchObject({ ok: false, step: 'setup' });
  });
});

describe('reusing the copy already on this computer', () => {
  // WHY (submit-ticket-3#ST3-Q1): the "ready" answer lived only in memory, so after every
  // restart the next setup downloaded YouCoded's code again into a NEW folder (-2, -3 …),
  // about 1 GB each. A finished copy on disk is now found and reused.
  const INVENTORY = { workspace: {}, youcoded: {}, 'wecoded-themes': {}, 'wecoded-marketplace': {} };
  const finished = (name: string, skip: string[] = []) => {
    const dir = path.join(home, 'YouCoded', 'Development', name);
    fs.mkdirSync(path.join(dir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'setup.sh'), '#!/bin/bash\n');
    fs.mkdirSync(path.join(dir, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'scripts', 'workspace-repos.json'), JSON.stringify(INVENTORY));
    for (const repo of Object.keys(INVENTORY).filter((r) => r !== 'workspace' && !skip.includes(r))) {
      fs.mkdirSync(path.join(dir, repo, '.git'), { recursive: true });
    }
    fs.mkdirSync(path.join(dir, 'youcoded', 'desktop'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'youcoded', 'desktop', 'package.json'), '{}');
    fs.writeFileSync(path.join(dir, 'my-work.txt'), 'keep');
    return dir;
  };

  // setup.sh clones the app repo first, so a copy killed partway must not pass as complete.
  it('skips a copy whose setup stopped before every repository was cloned', async () => {
    const partial = finished('youcoded-workspace', ['wecoded-marketplace']);
    const good = finished('youcoded-workspace-2');
    expect(await setupManagedWorkspace(() => {})).toEqual({ ok: true, path: good });
    expect(fs.existsSync(path.join(partial, 'my-work.txt'))).toBe(true); // left exactly as it was
  });

  it('uses the finished copy instead of downloading again', async () => {
    const dir = finished('youcoded-workspace');
    const registered: string[] = [];
    const r = await setupManagedWorkspace(p => registered.push(p));
    expect(r).toEqual({ ok: true, path: dir });
    expect(runs).toEqual([]);                 // no clone, no setup.sh
    expect(registered).toEqual([]);           // not re-added to the project list
    expect(fs.readFileSync(path.join(dir, 'my-work.txt'), 'utf8')).toBe('keep');
  });

  it('reports it ready when the screen asks, with nothing remembered in memory', async () => {
    const dir = finished('youcoded-workspace-2');
    expect(await workspaceSetupStatus()).toEqual({ state: 'ready', path: dir });
  });

  it('skips a half-made copy and leaves it exactly as it is', async () => {
    const half = path.join(home, 'YouCoded', 'Development', 'youcoded-workspace');
    fs.mkdirSync(path.join(half, '.git'), { recursive: true });   // clone started, setup never ran
    const good = finished('youcoded-workspace-2');
    const r = await setupManagedWorkspace(() => {});
    expect(r).toEqual({ ok: true, path: good });
    expect(fs.readdirSync(half)).toEqual(['.git']);
  });
});
