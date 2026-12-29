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
