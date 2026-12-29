// WHY: Stop moves a project's history aside while a round may still be running. That round must not call it damaged and build a new one,
// or "Sync again" finds two histories that look related and does not ask about a removed file.
import fs from 'fs';
import path from 'path';
import { describe, expect, it, vi } from 'vitest';
import { CarrierGitError } from '../../../src/main/mesh/files/git-run';
import { FilesWorld } from './world';

vi.setConfig({ testTimeout: 180_000 });
const gone = () => new CarrierGitError(['ls-files'], 128, 'fatal: not a git repository');

describe('a history that was moved aside', () => {
  it('is not damage: nothing is built in its place, by a running round or one that was let go of', async () => {
    const w = new FilesWorld(['A']);
    await w.device('A');
    w.write('A', 'a.txt', 'one');
    expect(await w.quiesce({ cap: 40 })).not.toBeNull();
    const d = w.devs.get('A')!; const project = d.project as any;
    const hist = path.join(d.root, '.youcoded', 'sync.git');
    fs.renameSync(hist, `${hist}-aside`);
    expect(await project.repairIfDamaged(gone())).toBe(false);
    expect(fs.existsSync(hist)).toBe(false);
    // a history there again (Sync again made a new one) is not the old object's to repair either
    fs.mkdirSync(hist);
    d.transport.unregister(d.space);
    expect(await project.repairIfDamaged(gone())).toBe(false);
    expect(fs.readdirSync(hist)).toEqual([]);
  });
});

describe('a check that was cut off', () => {
  it('says nothing about the history: a healthy one is not called damaged', async () => {
    const w = new FilesWorld(['A']);
    await w.device('A');
    w.write('A', 'a.txt', 'one');
    expect(await w.quiesce({ cap: 40 })).not.toBeNull();
    const project = w.devs.get('A')!.project as any;
    const real = project.sgit.run.bind(project.sgit);
    // killed, out of time, or out of memory, at whichever question the check asks
    for (const cut of [{ code: 1, err: '' }, { code: 124, err: '' }, { code: 137, err: '' }, { code: 128, err: 'fatal: Out of memory, malloc failed' }]) {
      for (const command of ['rev-parse', 'ls-files', 'rev-list', 'diff-index']) {
        project.sgit.run = async (args: string[], o: unknown) => (args[0] === command && !(cut.code === 1 && args.includes('--verify')) ? { out: '', ...cut } : real(args, o));
        expect([command, cut.code, await project.damaged(gone())]).toEqual([command, cut.code, false]);
      }
    }
    project.sgit.run = real;
  });
});

describe('the saved list of what is not syncing', () => {
  it('keeps saying why a save left a name out when the same name is also waiting', async () => {
    const w = new FilesWorld(['A']);
    await w.device('A');
    const project = w.devs.get('A')!.project as any;
    await project.saveLeft([{ path: 'shortcut', why: 'link' }], {});
    const held = { shortcut: { base: '', why: 'blocked' } };
    // twice: an update that holds the name, then another one
    await project.saveHeld(held); await project.saveHeld(held);
    expect(project.state.leftOut).toEqual([{ path: 'shortcut', why: 'link' }]);
    await project.saveHeld({});
    expect(project.state.leftOut).toEqual([{ path: 'shortcut', why: 'link' }]);
  });
});
