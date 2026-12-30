// What the app reads and writes of Claude Code's "Trust this folder?" record, on a throwaway home: the real ~/.claude.json is never touched.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

let home = ''; let project = ''; let file = '';
beforeEach(() => {
  home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yc-trust-'))); project = path.join(home, 'work', 'proj'); file = path.join(home, '.claude.json');
  fs.mkdirSync(project, { recursive: true });
  vi.stubEnv('HOME', home); vi.stubEnv('USERPROFILE', home); vi.resetModules();   // (the file's place is fixed when the module loads)
});
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(home, { recursive: true, force: true }); });
const load = () => import('../src/main/mcp-reconciler');
const key = (p: string): string => (process.platform === 'win32' ? p.replace(/\\/g, '/') : p);
const record = (projects: Record<string, unknown>): void => fs.writeFileSync(file, JSON.stringify({ projects, other: 1 }));

describe('does Claude Code trust a folder', () => {
  it('yes for a recorded folder, and for one below a recorded folder', async () => {
    const { claudeTrustsFolder } = await load();
    record({ [key(project)]: { hasTrustDialogAccepted: true } });
    expect(await claudeTrustsFolder(project)).toBe(true);
    record({ [key(path.dirname(project))]: { hasTrustDialogAccepted: true } });
    expect(await claudeTrustsFolder(project)).toBe(true);
  });
  it('no when nothing says yes: no file, unreadable, declined, a neighbour, the home folder alone, or a folder that is gone', async () => {
    const { claudeTrustsFolder } = await load();
    expect(await claudeTrustsFolder(project)).toBe(false);
    fs.writeFileSync(file, '{ not json'); expect(await claudeTrustsFolder(project)).toBe(false);
    record({ [key(project)]: { hasTrustDialogAccepted: false }, [key(`${project}-2`)]: { hasTrustDialogAccepted: true }, [key(path.join(project, 'sub'))]: { hasTrustDialogAccepted: true } });
    expect(await claudeTrustsFolder(project)).toBe(false);
    record({ [key(home)]: { hasTrustDialogAccepted: true } });
    expect(await claudeTrustsFolder(project)).toBe(false);
    record({ [key(path.join(home, 'gone'))]: { hasTrustDialogAccepted: true } });
    expect(await claudeTrustsFolder(path.join(home, 'gone'))).toBe(false);
  });
  it('on Windows the record is looked up by the path with forward slashes', async () => {
    const { claudeTrustsFolder } = await load();
    record({ [project.replace(/\\/g, '/')]: { hasTrustDialogAccepted: true } });
    expect(await claudeTrustsFolder(project, { platform: 'win32' })).toBe(true);
  });
});

describe('recording a copied project', () => {
  it('marks that one folder and leaves everything else as it was', async () => {
    const { trustCopiedProject } = await load();
    const before = { [key(path.dirname(project))]: { allowedTools: ['x'] } };
    record(before);
    await trustCopiedProject(project);
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ projects: { ...before, [key(project)]: { hasTrustDialogAccepted: true } }, other: 1 });
    expect(fs.existsSync(`${file}.lock`)).toBe(false);
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  });
  it('a record that cannot be read is left exactly as it is', async () => {
    const { trustCopiedProject } = await load();
    fs.writeFileSync(file, '{ half written');
    await trustCopiedProject(project);
    expect(fs.readFileSync(file, 'utf8')).toBe('{ half written');
  });
});
