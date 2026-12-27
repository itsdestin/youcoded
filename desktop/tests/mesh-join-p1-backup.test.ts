// The GitHub upload-only backup (card: Mesh). Cases carried over from the Mesh branch's transport tests.
import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { GitTransport } from '../src/main/sync-spaces/git-transport';
import type { SyncSpace } from '../src/main/sync-spaces/types';

describe('GitTransport token refusal', () => {
  // WHY (card #377): the GitHub token is remembered for a while; git refusing OUR token is what makes the client look again.
  it('tells the token source when git refuses the token, and only then', () => {
    const told = vi.fn();
    const t = new GitTransport({ deviceName: 'T', onAuthRejected: told });
    const note = (r: { code: number; stderr: string; tokenUsed: boolean }): void => (t as unknown as { noteAuthRejected(r: unknown): void }).noteAuthRejected({ stdout: '', ...r });
    note({ code: 128, stderr: "remote: Invalid username or password.\nfatal: Authentication failed for 'https://github.com/x/y.git/'", tokenUsed: true });
    expect(told).toHaveBeenCalledTimes(1);
    note({ code: 128, stderr: 'fatal: Authentication failed', tokenUsed: false });   // no token was used: nothing to forget
    note({ code: 128, stderr: 'fatal: unable to access: Could not resolve host', tokenUsed: true });   // offline is not a refusal
    note({ code: 0, stderr: 'Authentication failed', tokenUsed: true });
    expect(told).toHaveBeenCalledTimes(1);
  });
});

// THE GITHUB BACKUP AFTER THE SWITCH TO THE MESH (DECISIONS section 8): the device only PUSHES its own branch `mesh-backup/<id>`. It never pulls, never merges, never writes `main`
// (devices that have not updated yet still sync two-way on `main`), and a refused push is loud. Real git; a local bare repository stands in for GitHub; a temp folder for everything.
describe('GitTransport push-only backup', () => {
  const BRANCH = `mesh-backup/${'a1'.repeat(16)}`;
  const chat = (n: string) => `{"type":"user","message":"${n}"}\n`;
  async function world() {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-gt-backup-'));
    const bare = path.join(tmp, 'remote.git');
    execFileSync('git', ['init', '--bare', '--initial-branch=main', bare]);
    const mk = async (name: string, t: GitTransport): Promise<SyncSpace> => {
      const root = path.join(tmp, name); fs.mkdirSync(root, { recursive: true });
      const space: SyncSpace = { id: 'project:backup', kind: 'project', root };
      await t.init(space); await t.setRemote(space, bare); return space;
    };
    const put = (space: SyncSpace, rel: string, body: string) => { fs.mkdirSync(path.dirname(path.join(space.root, rel)), { recursive: true }); fs.writeFileSync(path.join(space.root, rel), body); };
    const remoteRef = (ref: string): string => { try { return execFileSync('git', ['--git-dir', bare, 'rev-parse', '--verify', '--quiet', ref], { encoding: 'utf8' }).trim(); } catch { return ''; } };
    const remoteFile = (ref: string, rel: string): string => { try { return execFileSync('git', ['--git-dir', bare, 'show', `${ref}:${rel}`], { encoding: 'utf8' }); } catch { return ''; } };
    return { tmp, bare, mk, put, remoteRef, remoteFile, done: () => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }) };
  }

  // WHY (switch-over: old and new never share files): the Mesh keeps a project's history in `.youcoded/sync.git`. A backup that committed there would move the Mesh's own `main`. It keeps to `backup.git`.
  it('a backup keeps to its own repository and never touches the one the Mesh keeps in sync.git', async () => {
    const w = await world();
    try {
      const a = new GitTransport({ deviceName: 'A', gitDirName: 'backup.git' });
      const A = await w.mk('a', a);
      // the Mesh's repository, standing in with one commit on main
      const sg = path.join(A.root, '.youcoded', 'sync.git'); fs.mkdirSync(path.dirname(sg), { recursive: true });
      execFileSync('git', ['init', '-q', '--bare', '--initial-branch=main', sg]);
      const tree = execFileSync('git', ['--git-dir', sg, 'hash-object', '-t', 'tree', '-w', '--stdin'], { input: '', encoding: 'utf8' }).trim();
      const mc = execFileSync('git', ['--git-dir', sg, '-c', 'user.name=M', '-c', 'user.email=m@m', 'commit-tree', tree, '-m', 'mesh'], { encoding: 'utf8' }).trim();
      execFileSync('git', ['--git-dir', sg, 'update-ref', 'refs/heads/main', mc]);
      const snapshot = (): string => execFileSync('git', ['--git-dir', sg, 'for-each-ref', '--format=%(refname) %(objectname)'], { encoding: 'utf8' }) + fs.readFileSync(path.join(sg, 'config'), 'utf8');
      const before = snapshot();
      w.put(A, 'notes/a.txt', 'one');
      expect((await a.push(A, 'backup', { pushOnly: { branch: BRANCH } })).pushed).toBe(true);
      w.put(A, 'notes/a.txt', 'two');
      expect((await a.push(A, 'backup', { pushOnly: { branch: BRANCH } })).pushed).toBe(true);
      expect(snapshot()).toBe(before);                                    // the Mesh's repository: same refs, same settings
      expect(fs.existsSync(path.join(A.root, '.youcoded', 'backup.git', 'HEAD'))).toBe(true);
      expect(w.remoteFile(BRANCH, 'notes/a.txt')).toBe('two');            // and the backup still reached the remote
    } finally { w.done(); }
  });

  it('uploads to its own branch, never pulls, and leaves main exactly as another device left it', async () => {
    const w = await world();
    try {
      const a = new GitTransport({ deviceName: 'A' }); const s = new GitTransport({ deviceName: 'Straggler' });
      const A = await w.mk('a', a); const S = await w.mk('s', s);
      w.put(A, 'Conversations/claude/transcripts/p/old.jsonl', chat('old'));
      expect((await a.push(A, 'two-way')).pushed).toBe(true);           // the last two-way sync before the update
      await s.pull(S);
      const pull = vi.spyOn(a, 'pull');
      // an old-version device keeps syncing two-way on main
      w.put(S, 'Conversations/claude/transcripts/p/straggler.jsonl', chat('straggler'));
      expect((await s.push(S, 'two-way')).pushed).toBe(true);
      const mainBefore = w.remoteRef('refs/heads/main');
      // the updated device writes a new chat and backs it up
      w.put(A, 'Conversations/claude/transcripts/p/new.jsonl', chat('new'));
      const r = await a.push(A, 'backup', { pushOnly: { branch: BRANCH } });
      expect(r.pushed).toBe(true);
      expect(w.remoteFile(BRANCH, 'Conversations/claude/transcripts/p/new.jsonl')).toBe(chat('new'));
      expect(w.remoteFile(BRANCH, 'Conversations/claude/transcripts/p/old.jsonl')).toBe(chat('old'));
      expect(w.remoteRef('refs/heads/main')).toBe(mainBefore);          // main untouched
      expect(w.remoteFile('main', 'Conversations/claude/transcripts/p/straggler.jsonl')).toBe(chat('straggler'));
      expect(pull).not.toHaveBeenCalled();                                // never pulled
      expect(fs.existsSync(path.join(A.root, 'Conversations/claude/transcripts/p/straggler.jsonl'))).toBe(false);   // and nothing was merged in
      // a second upload only adds to the branch (a fast-forward, not a rewrite)
      const tip = w.remoteRef(`refs/heads/${BRANCH}`);
      w.put(A, 'Conversations/claude/transcripts/p/new2.jsonl', chat('new2'));
      expect((await a.push(A, 'backup', { pushOnly: { branch: BRANCH } })).pushed).toBe(true);
      expect(execFileSync('git', ['--git-dir', w.bare, 'merge-base', '--is-ancestor', tip, `refs/heads/${BRANCH}`]).toString()).toBe('');
      expect(w.remoteRef('refs/heads/main')).toBe(mainBefore);
    } finally { w.done(); }
  });

  it('a refused push is loud and coded, never merged around or forced', async () => {
    const w = await world();
    try {
      const a = new GitTransport({ deviceName: 'A' });
      const A = await w.mk('a', a);
      w.put(A, 'Conversations/claude/transcripts/p/one.jsonl', chat('one'));
      expect((await a.push(A, 'backup', { pushOnly: { branch: BRANCH } })).pushed).toBe(true);
      // someone else writes the same branch (a second copy of this device's repository): GitHub will refuse a plain push
      const other = path.join(w.tmp, 'other'); execFileSync('git', ['clone', '-q', w.bare, other]);
      execFileSync('git', ['-C', other, 'checkout', '-q', '-b', 'x', `origin/${BRANCH}`]);
      fs.writeFileSync(path.join(other, 'intruder.txt'), 'x');
      execFileSync('git', ['-C', other, '-c', 'user.name=t', '-c', 'user.email=t@t', 'add', '-A']);
      execFileSync('git', ['-C', other, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'other']);
      execFileSync('git', ['-C', other, 'push', '-q', 'origin', `x:refs/heads/${BRANCH}`]);
      const theirs = w.remoteRef(`refs/heads/${BRANCH}`);
      const mainBefore = w.remoteRef('refs/heads/main');
      const pull = vi.spyOn(a, 'pull');
      w.put(A, 'Conversations/claude/transcripts/p/two.jsonl', chat('two'));
      await expect(a.push(A, 'backup', { pushOnly: { branch: BRANCH } })).rejects.toMatchObject({ syncErrorCode: 'backup-push-rejected' });
      expect(w.remoteRef(`refs/heads/${BRANCH}`)).toBe(theirs);          // not forced over
      expect(w.remoteRef('refs/heads/main')).toBe(mainBefore);
      expect(pull).not.toHaveBeenCalled();                                // and no recovery merge
      expect(fs.existsSync(path.join(A.root, 'intruder.txt'))).toBe(false);
    } finally { w.done(); }
  });

  it('a repository that is not confirmed private receives nothing, and only a well-formed backup branch is accepted', async () => {
    const w = await world();
    try {
      const a = new GitTransport({ deviceName: 'A' });
      const A = await w.mk('a', a);
      w.put(A, 'Conversations/claude/transcripts/p/one.jsonl', chat('one'));
      const calls: string[] = [];
      const verifyBeforePush = async (sp: SyncSpace) => { calls.push(sp.id); throw new Error('public'); };
      await expect(a.push(A, 'backup', { pushOnly: { branch: BRANCH, verifyBeforePush } })).rejects.toThrow('public');
      expect(calls).toEqual(['project:backup']);
      expect(w.remoteRef(`refs/heads/${BRANCH}`)).toBe('');
      expect(w.remoteRef('refs/heads/main')).toBe('');
      // asked again on EVERY push
      await expect(a.push(A, 'backup', { pushOnly: { branch: BRANCH, verifyBeforePush } })).rejects.toThrow('public');
      expect(calls.length).toBe(2);
      for (const bad of ['main', 'mesh-backup/short', `mesh-backup/${'A1'.repeat(16)}`, '../main']) {
        await expect(a.push(A, 'backup', { pushOnly: { branch: bad } })).rejects.toThrow(/not a backup branch/);
      }
      expect(w.remoteRef('refs/heads/main')).toBe('');
    } finally { w.done(); }
  });

  it('after a repair rebuilt the local history, its own backup branch is healed once (lease-protected, logged); main is never touched', async () => {
    const w = await world();
    try {
      const logs: string[] = [];
      const a = new GitTransport({ deviceName: 'A', log: (m) => logs.push(m) });
      const A = await w.mk('a', a);
      w.put(A, 'Conversations/claude/transcripts/p/one.jsonl', chat('one'));
      expect((await a.push(A, 'two-way')).pushed).toBe(true);
      expect((await a.push(A, 'backup', { pushOnly: { branch: BRANCH } })).pushed).toBe(true);
      const mainBefore = w.remoteRef('refs/heads/main');
      // what a tier-2 repair does: the hidden repository is thrown away and started again, so its history no longer descends from what GitHub holds
      fs.rmSync((a as any).gitDir(A), { recursive: true, force: true });
      await a.init(A); await a.setRemote(A, w.bare);
      w.put(A, 'Conversations/claude/transcripts/p/two.jsonl', chat('two'));
      const r = await a.push(A, 'backup', { pushOnly: { branch: BRANCH } });
      expect(r.pushed).toBe(true);
      expect(w.remoteFile(BRANCH, 'Conversations/claude/transcripts/p/two.jsonl')).toBe(chat('two'));
      expect(w.remoteRef('refs/heads/main')).toBe(mainBefore);
      expect(logs.some((l) => l.includes('backup heal'))).toBe(true);
      // and it keeps working as a plain push afterwards
      w.put(A, 'Conversations/claude/transcripts/p/three.jsonl', chat('three'));
      expect((await a.push(A, 'backup', { pushOnly: { branch: BRANCH } })).pushed).toBe(true);
    } finally { w.done(); }
  });

  it('an idle device whose branch already equals its tip reports contact (so its last-upload time moves on); a different branch is not mistaken for current', async () => {
    const w = await world();
    try {
      const a = new GitTransport({ deviceName: 'A' });
      const A = await w.mk('a', a);
      w.put(A, 'Conversations/claude/transcripts/p/one.jsonl', chat('one'));
      expect((await a.push(A, 'backup', { pushOnly: { branch: BRANCH } })).pushed).toBe(true);
      expect(await a.push(A, 'backup', { pushOnly: { branch: BRANCH } })).toMatchObject({ pushed: false, contacted: true });
      // GitHub's copy of the branch goes missing: nothing new locally, but the backup is NOT current, so it is sent again
      execFileSync('git', ['--git-dir', w.bare, 'update-ref', '-d', `refs/heads/${BRANCH}`]);
      expect((await a.push(A, 'backup', { pushOnly: { branch: BRANCH } })).pushed).toBe(true);
      expect(w.remoteRef(`refs/heads/${BRANCH}`)).not.toBe('');
    } finally { w.done(); }
  });
});
