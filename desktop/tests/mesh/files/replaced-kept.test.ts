// A change from another device replaces a file here: what was here can be got back from that file's earlier versions (kept 30 days).
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { getFileVersions, installFileVersions, keepReplacedByDevice } from '../../../src/main/artifacts/file-versions';
import { tmp } from '../helpers';
import { FilesWorld } from './world';

const settle = async (w: FilesWorld): Promise<void> => { expect(await w.quiesce({ cap: 400 })).not.toBeNull(); };

describe('a file replaced by another device’s change', () => {
  it('keeps what was here as an earlier version; a new file and an unchanged one keep nothing', async () => {
    installFileVersions(tmp('versions-'));
    const w = new FilesWorld(['A', 'B']); await w.device('A'); await w.device('B', { replaced: keepReplacedByDevice });
    w.write('A', 'notes.txt', 'first\n'); w.write('A', 'same.txt', 'same\n'); await settle(w);
    const at = (name: string): string => path.join(w.devs.get('B')!.root, name);
    const kept = async (name: string) => (await getFileVersions()!.list(at(name))).versions;
    expect(await kept('notes.txt')).toEqual([]);
    w.write('A', 'notes.txt', 'second\n'); await settle(w);
    expect(fs.readFileSync(at('notes.txt'), 'utf8')).toBe('second\n');
    const versions = await kept('notes.txt');
    expect(versions.map((v) => [v.reason, v.bytes])).toEqual([['other-device', 'first\n'.length]]);
    expect(await kept('same.txt')).toEqual([]);
    expect(await getFileVersions()!.restore({ projectRoot: w.devs.get('B')!.root, fullPath: at('notes.txt'), mustStayInRoot: true, versionId: versions[0].id })).toEqual({ ok: true });
    expect(fs.readFileSync(at('notes.txt'), 'utf8')).toBe('first\n');
  }, 60_000);
});
