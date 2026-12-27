import fs from 'node:fs';
import os from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import { mayLookAt, peerFolderIsDir } from '../src/main/peer-folder';
import { projectFolderIsHere } from '../src/main/mesh/project-here';

describe('a folder written by another device', () => {
  it('a network address that is not saved here is never looked at', async () => {
    const stat = vi.spyOn(fs.promises, 'stat');
    for (const p of ['\\\\host\\share', '//host/share', '\\/host/share', '\\\\?\\UNC\\host\\share']) expect(await peerFolderIsDir(p)).toBe(false);
    expect(stat).not.toHaveBeenCalled();
    stat.mockRestore();
  });
  it('a saved network folder, and any ordinary one, may be looked at', async () => {
    expect(mayLookAt('//host/share', () => [{ path: '//host/share' }])).toBe(true);
    expect(mayLookAt('//host/other', () => [{ path: '//host/share' }])).toBe(false);
    for (const p of ['/home/x/p', 'C:\\work', '~/x', '~']) expect(mayLookAt(p, () => [])).toBe(true);
    expect(await peerFolderIsDir(os.tmpdir())).toBe(true);
  });
});

describe('"is this project here?"', () => {
  it('answers no for an unsaved network address without looking', async () => {
    const stat = vi.spyOn(fs.promises, 'stat');
    expect(await projectFolderIsHere('//host/share')).toBe(false);
    expect(stat).not.toHaveBeenCalled();
    stat.mockRestore();
  });
});
