// Things that used to leave a project not syncing and now do not (plan 2026-12-22-mesh-nothing-stuck). Real git, real carrier, in-process devices.
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { FilesWorld } from './world';
import { surveyFolder } from '../../../src/main/mesh/files/survey';
import { tmp } from '../helpers';

describe('a folder a person named like a build folder', () => {
  it('with capitals ("Build", "Out") it syncs like any other folder', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    w.write('A', 'Build/plan.txt', 'plan\n'); w.write('A', 'trip/Out/list.txt', 'list\n'); w.write('A', 'notes.txt', 'n\n');
    await w.quiesce();
    expect(w.read('B', 'Build/plan.txt')).toBe('plan\n');
    expect(w.read('B', 'trip/Out/list.txt')).toBe('list\n');
    expect(w.read('B', 'notes.txt')).toBe('n\n');
  }, 600_000);
});

describe('one file or folder the other devices could not take', () => {
  it('stays on its own device while everything else syncs, instead of stopping the project', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    const deep = `${'d/'.repeat(70)}deep.txt`;
    w.write('A', 'seed.txt', 's\n'); await w.quiesce();
    w.write('A', '.../dots.txt', 'x'); w.write('A', 'back\\slash.txt', 'x'); w.write('A', 'git~1/x.txt', 'x'); w.write('A', deep, 'x');
    w.write('A', 'notes.txt', 'n\n');
    await w.quiesce();
    expect(w.read('B', 'notes.txt')).toBe('n\n');
    expect(w.files('B')).toEqual(['notes.txt', 'seed.txt']);
    expect(w.read('A', '.../dots.txt')).toBe('x');
    expect(w.events('A').filter((e) => e.type === 'unsafe-outgoing')).toEqual([]);
    // and a folder holding such names can still be shared with a device that has none of it
    const survey = await surveyFolder(w.devs.get('A')!.root, { workDir: tmp('survey-') });
    expect(survey.issues).toEqual([]);
  }, 600_000);
});
