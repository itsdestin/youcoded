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
    w.write('A', '.../dots.txt', 'x'); if (process.platform !== 'win32') w.write('A', 'back\\slash.txt', 'x');   /* on Windows that is an ordinary file in a folder */ w.write('A', 'git~1/x.txt', 'x'); w.write('A', deep, 'x');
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

describe('trouble that ends by itself', () => {
  it('is kept from the screens unless it lasts; what needs a person is shown at once', async () => {
    const w = new FilesWorld(['A', 'B']); const told = vi.fn(); await w.device('A', { onAttention: told });
    const p = w.devs.get('A')!.project;
    for (const r of ['large-deletion', 'file-kept-changing', 'transfer-stopped', 'history-rebuilt']) p.noteAttention(r);
    p.noteAttention('file-over-limit', 'v.mp4');
    expect(p.attentionNow().map((a) => a.reason)).toEqual(['file-over-limit']);
    expect(told).toHaveBeenCalledTimes(1);
    w.tick += 2 * 3600 / 2;   // two hours later, none of them over
    expect(p.attentionNow()).toHaveLength(5);
  }, 600_000);
});

describe('an update that has not arrived', () => {
  it('is not asked of a device that is off, and goes on being asked (slowly) after the first tries', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    w.write('A', 'seed.txt', 's'); await w.quiesce();
    const B = w.devs.get('B')!.project;
    let wants = 0;
    const run = async (rounds: number): Promise<void> => {
      for (let i = 0; i < rounds; i++) {
        w.queue = w.queue.filter((m) => m.kind !== 'files.bundle-chunk');   // no piece ever gets through
        await w.step();
        wants += w.queue.filter((m) => m.kind === 'files.want').length; w.queue = w.queue.filter((m) => m.kind !== 'files.want');
      }
    };
    w.write('A', 'new.txt', 'n'); await w.devs.get('A')!.project.pump(); await w.devs.get('A')!.project.hello();
    w.tick += 3; w.queue = w.queue.filter((m) => m.kind !== 'files.bundle-chunk'); await w.deliver();   // B is told of it, and only told
    w.offline.add('A'); await run(100);
    expect(wants).toBe(0);
    w.offline.delete('A'); await run(120);
    expect(wants).toBe(5);
    w.tick += 400; await run(2);   // more than ten minutes later
    expect(wants).toBe(6);
    await w.quiesce();
    expect(w.read('B', 'new.txt')).toBe('n');
    expect((await B.status()).attention).toEqual([]);
  }, 600_000);
});
