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

  it('with neither, is set aside and written fresh at once', async () => {
    const { root, file } = setup();
    fs.writeFileSync(file, 'garbage');
    expect(await repair(root)).toEqual([]);
    expect(await repair(root)).toEqual([]);
    expect(await state(root)).toEqual(['active']);
    expect(fs.readFileSync(`${file}.damaged`, 'utf8')).toBe('garbage');
  });

  it('from a newer version is not damage: read, left as it is, and its unknown fields kept by a change', async () => {
    const { root, file } = setup();
    const newer = JSON.stringify({ schemaVersion: 2, name: 'notes', repoName: 'r', state: 'active', colour: 'red' });
    fs.writeFileSync(file, newer);
    expect([await repair(root), await projectRecordsReadable(root), fs.readFileSync(file, 'utf8')]).toEqual([[], true, newer]);
    await setProjectStopped(root, 'notes', 'r');
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toMatchObject({ schemaVersion: 2, colour: 'red', state: 'stopped' });
    const guarded = JSON.stringify({ schemaVersion: 2, name: 'notes', repoName: 'r', state: 'active', must: ['x'] });
    fs.writeFileSync(file, guarded);
    await setProjectStopped(root, 'notes', 'r');
    expect(fs.readFileSync(file, 'utf8')).toBe(guarded);
  });
});
