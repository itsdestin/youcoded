// A damaged "stopped" record must not start the project again: it is put back from this device's second copy or from what the other devices say, and until then nothing new starts.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ensureProjectEntry, projectRecordsReadable, readProjectRegistry, repairProjectRecords, setProjectStopped } from '../../src/main/sync-spaces/project-registry';
import { tmp } from './helpers';

const setup = () => { const root = tmp('repair-'); ensureProjectEntry(root, { name: 'notes', repoName: 'r' }); return { root, file: path.join(root, 'ProjectSync', 'notes.json') }; };
const repair = (root: string, elsewhere = false) => repairProjectRecords(root, () => 'r', async () => elsewhere);
const state = async (root: string) => (await readProjectRegistry(root)).map((e) => e.state);

describe('a damaged project record', () => {
  it('is put back from the second copy, stopped staying stopped', async () => {
    const { root, file } = setup();
    await setProjectStopped(root, 'notes', 'r');
    fs.writeFileSync(file, '{"half');
    expect(await repair(root)).toEqual([]);
    expect(await state(root)).toEqual(['stopped']);
  });

  it('with no second copy, takes "stopped" from the other devices', async () => {
    const { root, file } = setup();
    fs.writeFileSync(file, 'garbage');
    expect(await repair(root, true)).toEqual([]);
    expect(await state(root)).toEqual(['stopped']);
  });

  it('with neither, is set aside and named until the project has a record again', async () => {
    const { root, file } = setup();
    fs.writeFileSync(file, 'garbage');
    expect(await repair(root)).toEqual(['notes']);
    expect(await projectRecordsReadable(root)).toBe(true);
    expect(fs.readFileSync(`${file}.damaged`, 'utf8')).toBe('garbage');
    expect(await repair(root)).toEqual(['notes']);
    ensureProjectEntry(root, { name: 'notes', repoName: 'r' });
    expect(await repair(root)).toEqual([]);
  });
});
