// Pre-answering "Trust this folder?" for the app's own talk-only folder, and for nothing else (two-computer run 5). Every write goes to a temp home, never the real one.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { talkOnlySharedDir, trustTalkOnlyFolder } from '../src/main/talk-only-settings';

let root: string; let home: string; let userData: string;
const cfgFile = () => path.join(home, '.claude.json');
const read = () => JSON.parse(fs.readFileSync(cfgFile(), 'utf8'));
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'talk-trust-')); home = path.join(root, 'home'); userData = path.join(root, 'userData'); fs.mkdirSync(home); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

describe('trustTalkOnlyFolder', () => {
  it('marks the shared talk-only folder as trusted, the way Claude Code records a yes, and keeps everything else in the file', async () => {
    fs.writeFileSync(cfgFile(), JSON.stringify({ numStartups: 7, projects: { '/p/other': { hasTrustDialogAccepted: false, allowedTools: ['x'] } } }));
    const dir = talkOnlySharedDir(userData);
    expect(await trustTalkOnlyFolder(userData, dir, home)).toBe(true);
    const c = read();
    expect(c.projects[dir].hasTrustDialogAccepted).toBe(true);
    expect(c.numStartups).toBe(7); expect(c.projects['/p/other']).toEqual({ hasTrustDialogAccepted: false, allowedTools: ['x'] });
  });
  it('creates the file when there is none', async () => {
    const dir = talkOnlySharedDir(userData);
    expect(await trustTalkOnlyFolder(userData, dir, home)).toBe(true);
    expect(read().projects[dir].hasTrustDialogAccepted).toBe(true);
  });
  it('never marks any other folder: a folder the person chose, or one that only looks alike, is refused and the file is untouched', async () => {
    fs.writeFileSync(cfgFile(), '{"projects":{}}');
    for (const other of ['/home/me/projects/mine', path.join(userData, 'talk-only'), path.join(userData, 'talk-only', 'shared', 'sub'), path.join(userData, 'talk-only', 'shared2'), home]) {
      expect(await trustTalkOnlyFolder(userData, other, home)).toBe(false);
    }
    expect(fs.readFileSync(cfgFile(), 'utf8')).toBe('{"projects":{}}');
  });
  it('never replaces a config file it cannot read as JSON', async () => {
    fs.writeFileSync(cfgFile(), '{ not json');
    expect(await trustTalkOnlyFolder(userData, talkOnlySharedDir(userData), home)).toBe(false);
    expect(fs.readFileSync(cfgFile(), 'utf8')).toBe('{ not json');
  });
  it('an already-trusted folder is left alone (the file is not rewritten)', async () => {
    const dir = talkOnlySharedDir(userData);
    const body = JSON.stringify({ projects: { [dir]: { hasTrustDialogAccepted: true } } });
    fs.writeFileSync(cfgFile(), body);
    expect(await trustTalkOnlyFolder(userData, dir, home)).toBe(true);
    expect(fs.readFileSync(cfgFile(), 'utf8')).toBe(body);
  });
});
