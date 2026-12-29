// A file that cannot be written here, or read where it was changed (open in another program, no permission): both say "Waiting", and it is written by itself once free.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SyncSpace } from '../../src/main/sync-spaces/types';
import type { MeshProject } from '../../src/main/mesh/files/project';
import { serviceWorld, type SDev } from './service-world';
import { tmp } from './helpers';

vi.mock('../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
let W: ReturnType<typeof serviceWorld>;
const locked: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); for (const d of locked.splice(0)) fs.chmodSync(d, 0o755); await W?.stopAll(); });
const read = (f: string): string => fs.readFileSync(f, 'utf8');

async function pair() {
  W = serviceWorld(['A', 'B'], { files: true });
  const D: Record<string, SDev> = {}; const S: Record<string, SyncSpace> = {}; const P: Record<string, MeshProject> = {};
  for (const n of ['A', 'B']) D[n] = await W.boot(n);
  await D.A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => ['A', 'B'].every((n) => D[n].svc.status().rosterCount >= 3), 'all know all', 120_000);
  for (const n of ['A', 'B']) { const root = path.join(tmp(`locked-${n}-`), 'work'); fs.mkdirSync(root, { recursive: true }); S[n] = { id: 'project:p1', kind: 'project', root }; }
  fs.mkdirSync(path.join(S.A.root, 'sub')); fs.writeFileSync(path.join(S.A.root, 'sub', 'report.txt'), 'first\n');
  for (const n of ['A', 'B']) P[n] = await D[n].svc.registerProject(S[n], 'p1');
  const rounds = async (): Promise<void> => { for (const n of ['A', 'B']) await P[n].pump(); await W.elapse(1_000, 500); };
  const waiting = async (): Promise<number[]> => [(await D.A.svc.waitingProjects()).length, (await D.B.svc.waitingProjects()).length];
  const a = path.join(S.A.root, 'sub', 'report.txt'); const b = path.join(S.B.root, 'sub', 'report.txt');
  await W.until(async () => { await rounds(); return fs.existsSync(b) && (await waiting()).join() === '0,0'; }, 'the start arrives', 120_000);
  const send = async (text: string) => {
    fs.writeFileSync(a, text);
    await W.until(async () => { await rounds(); return (await P.B.head()) === (await P.A.head()) && P.B.anyLocked; }, 'B has heard of it and cannot write it', 120_000);
    for (let i = 0; i < 4; i++) await rounds();
  };
  return { D, S, P, a, b, rounds, waiting, send };
}
/** By itself: no round is asked for, only its own retry. */
const writtenByItself = (b: string, text: string) => vi.waitFor(() => expect(read(b)).toBe(text), { timeout: 100_000, interval: 250 });

describe('a file that cannot be read or written yet', () => {
  it.skipIf(process.platform === 'win32')('no permission: Waiting on both, written by itself once allowed, then Synced', async () => {
    const { D, S, b, rounds, waiting, send } = await pair();
    locked.push(path.join(S.B.root, 'sub')); fs.chmodSync(locked[0], 0o500);
    await send('second\n');
    expect([read(b), await waiting()]).toEqual(['first\n', [1, 1]]);
    // and the box on that computer can name it
    expect(D.B.svc.notSyncingProjects()).toEqual([{ folder: expect.any(String), files: [{ path: expect.stringMatching(/^sub/), why: expect.stringMatching(/^(unwritable|unreadable)$/) }] }]);
    fs.chmodSync(locked[0], 0o755);
    await writtenByItself(b, 'second\n');
    await W.until(async () => { await rounds(); return (await waiting()).join() === '0,0'; }, 'both say Synced', 120_000);
  }, 600_000);

  it('open in another program, and changed there meanwhile: both versions are kept', async () => {
    const { S, b, rounds, waiting, send } = await pair();
    let busy = true; const rename = fs.promises.rename.bind(fs.promises);
    vi.spyOn(fs.promises, 'rename').mockImplementation(async (from, to) => { if (busy && (String(to) === b || String(from) === b)) throw Object.assign(new Error('busy'), { code: 'EBUSY' }); return rename(from, to); });
    // (a program that holds a file also refuses to have it moved away)
    await send('from A\n');
    fs.writeFileSync(b, 'typed on B meanwhile\n');
    for (let i = 0; i < 10; i++) await rounds();
    // tries that fail leave nothing behind (more than ten have been made by now: every round tries)
    expect(fs.readdirSync(path.join(S.B.root, '.youcoded', 'mesh-files', 'tmp'))).toEqual([]);
    expect([read(b), await waiting()]).toEqual(['typed on B meanwhile\n', [1, 1]]);
    busy = false;
    await writtenByItself(b, 'from A\n');
    const all = fs.readdirSync(path.join(S.B.root, 'sub')).map((f) => read(path.join(S.B.root, 'sub', f)));
    expect(all).toContain('typed on B meanwhile\n');
    await W.until(async () => { await rounds(); return (await waiting()).join() === '0,0'; }, 'both say Synced', 120_000);
  }, 600_000);

  it.skipIf(process.platform === 'win32')('cannot be read where it was changed: Waiting on both, sent by itself once allowed', async () => {
    const { a, b, rounds, waiting } = await pair();
    fs.writeFileSync(a, 'second\n'); fs.chmodSync(a, 0o000);
    try {
      for (let i = 0; i < 6; i++) await rounds();
      expect([read(b), await waiting()]).toEqual(['first\n', [1, 1]]);
    } finally { fs.chmodSync(a, 0o644); }
    await writtenByItself(b, 'second\n');
    await W.until(async () => { await rounds(); return (await waiting()).join() === '0,0'; }, 'both say Synced', 120_000);
  }, 600_000);

  it('what a stop in the middle of a write left behind is cleared at the next start', async () => {
    const { D, S } = await pair();
    const left = path.join(S.B.root, '.youcoded', 'mesh-files', 'tmp', 'w-1-0');
    fs.mkdirSync(path.dirname(left), { recursive: true }); fs.writeFileSync(left, 'half a copy');
    await W.stop('B'); D.B = await W.boot('B'); await D.B.svc.registerProject(S.B, 'p1');
    expect(fs.existsSync(left)).toBe(false);
  }, 600_000);
});
