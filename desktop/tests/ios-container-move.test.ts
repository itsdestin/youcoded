// iOS can move the app's data folder between installs; saved paths must follow (ios/runtime/container-move.ts). The
// shapes are those read off a real iPhone.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { moveContainerPaths } from '../../ios/runtime/container-move';

const OLD = '80BCB57E-9B11-4D60-94B0-198A1B34913A';
const NEW = '79FC5CAE-D80E-4D4D-917D-EFCC60BE6C9A';
let root: string;
let home: string;
const at = (id: string, rest: string) => `/var/mobile/Containers/Data/Application/${id}/${rest}`;
const write = (rel: string, value: unknown) => { const f = path.join(home, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, typeof value === 'string' ? value : JSON.stringify(value)); };
const read = (rel: string) => fs.readFileSync(path.join(home, rel), 'utf8');

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ios-move-'));
  // WHY forward slashes: the code reads the iPhone's folder name out of a '/'-separated path, and on Windows path.join would
  // write '\\' (this test failed there on GitHub, 2026-12-20). The phone itself only ever has '/'.
  home = `${root.replace(/\\/g, '/')}/Containers/Data/Application/${NEW}/Documents`;
  fs.mkdirSync(home, { recursive: true });
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

// WHY not on Windows: the repair only ever runs on an iPhone, and reads its `/` paths.
describe.skipIf(process.platform === 'win32')('moveContainerPaths', () => {
  it('points saved add-on paths at the folder the app lives in now', () => {
    write('.claude/plugins/installed_plugins.json', { plugins: { 'a@youcoded': [{ installPath: at(OLD, 'Documents/.claude/plugins/marketplaces/youcoded/plugins/a') }], 'b@youcoded': [{ installPath: at(NEW, 'Documents/.claude/plugins/marketplaces/youcoded/plugins/b') }] } });
    write('.claude/youcoded-skills.json', { packages: { a: { components: [{ type: 'plugin', path: at(OLD, 'Documents/x') }] } } });
    const report = moveContainerPaths(home);
    expect(report).toMatchObject({ from: [OLD], files: 2 });
    expect(read('.claude/plugins/installed_plugins.json')).not.toContain(OLD);
    expect(JSON.parse(read('.claude/plugins/installed_plugins.json')).plugins['a@youcoded'][0].installPath).toBe(at(NEW, 'Documents/.claude/plugins/marketplaces/youcoded/plugins/a'));
    expect(JSON.parse(read('.claude/youcoded-skills.json')).packages.a.components[0].path).toBe(at(NEW, 'Documents/x'));
  });

  it('brings conversations filed under the old folder name across, without replacing any', () => {
    const slug = (id: string) => `-var-mobile-Containers-Data-Application-${id}-Library-Application-Support-userdata-No-folder`;
    write(`.youcoded/sessions/${slug(OLD)}/old-chat.jsonl`, 'old');
    write(`.youcoded/sessions/${slug(OLD)}/same.jsonl`, 'from old');
    write(`.youcoded/sessions/${slug(NEW)}/new-chat.jsonl`, 'new');
    write(`.youcoded/sessions/${slug(NEW)}/same.jsonl`, 'from new');
    moveContainerPaths(home);
    expect(read(`.youcoded/sessions/${slug(NEW)}/old-chat.jsonl`)).toBe('old');
    expect(read(`.youcoded/sessions/${slug(NEW)}/new-chat.jsonl`)).toBe('new');
    expect(read(`.youcoded/sessions/${slug(NEW)}/same.jsonl`)).toBe('from new');
    // The one that could not be brought across is still where it was: nothing is deleted.
    expect(read(`.youcoded/sessions/${slug(OLD)}/same.jsonl`)).toBe('from old');
  });

  it('leaves add-on code alone, and does nothing at all the second time', () => {
    write('.claude/plugins/marketplaces/youcoded/plugins/a/plugin.json', { note: at(OLD, 'x/') });
    write('.claude/settings.json', { dir: at(OLD, 'Documents/YouCoded') });
    expect(moveContainerPaths(home)?.files).toBe(1);
    expect(read('.claude/plugins/marketplaces/youcoded/plugins/a/plugin.json')).toContain(OLD);
    write('.claude/later.json', { dir: at(OLD, 'Documents/YouCoded') });
    expect(moveContainerPaths(home)).toBeNull();
    expect(read('.claude/later.json')).toContain(OLD);
  });

  // Otherwise every older conversation says "Couldn't resume this conversation."
  it('corrects the folder a conversation says it belongs to, so it can be reopened', () => {
    const slug = (id: string) => `-var-mobile-Containers-Data-Application-${id}-Library-Application-Support-userdata-No-folder`;
    const header = { v: 1, sessionId: 'chat', cwd: at(OLD, 'Library/Application Support/userdata/No folder') };
    const step = { type: 'tool-use', data: { toolInput: { command: `cd "${at(OLD, 'Documents/quake-lab')}" && echo "café ☕"` } } };
    write(`.youcoded/sessions/${slug(OLD)}/chat.jsonl`, JSON.stringify(header) + '\n' + JSON.stringify(step) + '\n');
    moveContainerPaths(home);
    const lines = read(`.youcoded/sessions/${slug(NEW)}/chat.jsonl`).split('\n');
    expect(JSON.parse(lines[0]).cwd).toBe(at(NEW, 'Library/Application Support/userdata/No folder'));
    // The assistant's earlier steps follow too, and nothing else in the file changes (accents, emoji).
    expect(JSON.parse(lines[1]).data.toolInput.command).toBe(`cd "${at(NEW, 'Documents/quake-lab')}" && echo "café ☕"`);
  });

  it('runs once more on a phone that only ran the first version of this repair', () => {
    write('.youcoded/.container-id', NEW + '\n');
    write('.youcoded/sessions/x/chat.jsonl', JSON.stringify({ cwd: at(OLD, 'Documents') }) + '\n');
    expect(moveContainerPaths(home)?.files).toBe(1);
    expect(read('.youcoded/sessions/x/chat.jsonl')).not.toContain(OLD);
    expect(moveContainerPaths(home)).toBeNull();
  });

  it('is not an iPhone: nothing happens', () => {
    expect(moveContainerPaths(os.tmpdir())).toBeNull();
  });
  // A Claude Code chat loses its folder across an update too.
  it('corrects a Claude Code chat, Claude Code\'s own folder record and the app\'s records, and keeps the chat\'s date', () => {
    const slug = (id: string) => `-var-mobile-Containers-Data-Application-${id}-Library-Application-Support-userdata-No-folder`;
    const line = (id: string) => JSON.stringify({ type: 'user', cwd: at(id, 'Library/Application Support/userdata/No folder') }) + '\n';
    write(`.claude/projects/${slug(OLD)}/chat.jsonl`, line(OLD));
    const day = new Date('2026-12-01T10:00:00Z');
    fs.utimesSync(path.join(home, `.claude/projects/${slug(OLD)}/chat.jsonl`), day, day);
    write('.claude.json', { projects: { [at(OLD, 'Library/Application Support/userdata/No folder')]: { hasTrustDialogAccepted: true } } });
    const userData = path.join(path.dirname(home), 'Library/Application Support/userdata');
    fs.mkdirSync(userData, { recursive: true });
    fs.writeFileSync(path.join(userData, 'index.json'), JSON.stringify({ root: at(OLD, 'Library/Application Support/userdata/No folder') }));
    moveContainerPaths(home);
    const chat = `.claude/projects/${slug(NEW)}/chat.jsonl`;
    expect(read(chat)).toBe(line(NEW));
    expect(fs.statSync(path.join(home, chat)).mtime.toISOString()).toBe(day.toISOString());
    expect(Object.keys(JSON.parse(read('.claude.json')).projects)).toEqual([at(NEW, 'Library/Application Support/userdata/No folder')]);
    expect(fs.readFileSync(path.join(userData, 'index.json'), 'utf8')).not.toContain(OLD);
  });
});
