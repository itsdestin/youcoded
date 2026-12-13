// The project's own git history on a first copy (second step of the copy): all-or-nothing, nothing recorded as deleted, and a skipped history is visible.
import { execFileSync } from 'node:child_process';
import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { CarrierGit } from '../../../src/main/mesh/files/git-run';
import { CHAT, jobRig } from './fetch-rig';

const git = (cwd: string, ...a: string[]): string => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', ...a], { cwd, encoding: 'utf8' }).trim();
function repoOnA(folder: string): void {
  git(folder, 'init', '-q', '--initial-branch=trunk'); fs.appendFileSync(path.join(folder, '.git', 'info', 'exclude'), '.youcoded/\n');   // as the app does on the sender
  fs.writeFileSync(path.join(folder, 'a.txt'), 'one\n'); fs.writeFileSync(path.join(folder, '.env'), 'KEY=1\n');
  git(folder, 'add', '-A'); git(folder, 'add', '-f', '.env'); git(folder, 'commit', '-qm', 'first');   // the secret file is IN the sender's history (a person committed it)
}
const dest = (r: { homeB: string }): string => path.join(r.homeB, 'A', 'work');

describe('the project\'s own git history on a first copy', () => {
  // WHY (run 3): "about 4 minutes of placing with no visible change" was the history download; its bytes now move the strip
  it('the history download reports its bytes as progress under "placing" (the strip moves)', async () => {
    const r = await jobRig({ homeA: (base) => base }); repoOnA(r.folderA); fs.writeFileSync(path.join(r.folderA, 'big.bin'), Buffer.alloc(900_000, 7)); git(r.folderA, 'add', 'big.bin'); git(r.folderA, 'commit', '-qm', 'big');
    expect((await r.fetcher.start(CHAT)).ok).toBe(true); await r.fetcher.idle();
    const placing = (r.events as Array<{ type: string; phase?: string; bytesDone: number; bytesTotal: number }>).filter((e) => e.type === 'progress' && e.phase === 'placing');
    expect(placing.length).toBeGreaterThan(1);
    expect(placing[placing.length - 1].bytesDone).toBe(placing[placing.length - 1].bytesTotal);
    expect(new Set(placing.map((e) => e.bytesDone)).size).toBeGreaterThan(1);   // the numbers change
  }, 60000);


  it('a fetch that fails leaves NO .git (and no temp folder), so a later attempt starts again', async () => {
    const r = await jobRig({ homeA: (base) => base }); repoOnA(r.folderA);
    const orig = CarrierGit.prototype.run;
    const spy = vi.spyOn(CarrierGit.prototype, 'run').mockImplementation(function (this: CarrierGit, args: string[], o?: Parameters<CarrierGit['run']>[1]) { if (args[0] === 'read-tree' && this.gitDir.includes('.yc-git-')) return Promise.reject(new Error('killed half way')); return orig.call(this, args, o); });
    try {
      expect((await r.fetcher.start(CHAT)).ok).toBe(true); await r.fetcher.idle();
    } finally { spy.mockRestore(); }
    expect(r.events.filter((e) => e.type === 'failed')).toEqual([]); expect(r.events.some((e) => e.type === 'done')).toBe(true);                       // the files and sync are whole
    expect(fs.existsSync(path.join(dest(r), '.git'))).toBe(false);
    expect(fs.readdirSync(path.dirname(dest(r)))).toEqual(['work']);                  // nothing half-built beside it
  }, 60000);

  it('a path the copy did not bring (a committed secret) is not recorded as deleted; the branch name is the sender\'s', async () => {
    const r = await jobRig({ homeA: (base) => base }); repoOnA(r.folderA);
    expect((await r.fetcher.start(CHAT)).ok).toBe(true); await r.fetcher.idle();
    const d = dest(r);
    expect(fs.existsSync(path.join(d, '.env'))).toBe(false);
    expect(git(d, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('trunk');
    expect(git(d, 'log', '--format=%s')).toBe('first');
    expect(git(d, 'status', '--porcelain')).toBe('');                                  // no " D .env"
    git(d, 'add', '-A'); expect(git(d, 'status', '--porcelain')).toBe('');            // and `add -A` does not stage a deletion
  }, 60000);

  it('a history too large to copy is put on the project\'s sync problems list', async () => {
    const noted: Array<[string, string]> = [];
    const r = await jobRig({ homeA: (base) => base }, { noteProblem: (f, why) => { noted.push([f, why]); } }); repoOnA(r.folderA);
    const orig = r.client.begin.bind(r.client);
    r.client.begin = (async (...a: Parameters<typeof orig>) => (a[4] ? { ok: false as const, reason: 'too-large' as const } : orig(...a))) as typeof r.client.begin;
    expect((await r.fetcher.start(CHAT)).ok).toBe(true); await r.fetcher.idle();
    expect(noted).toEqual([[dest(r), 'history-not-copied']]);
    expect(fs.existsSync(path.join(dest(r), '.git'))).toBe(false);
  }, 60000);
});
