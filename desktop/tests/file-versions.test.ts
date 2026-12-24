// Earlier versions of files the assistant changed: kept by Write and Edit, restored undoably, capped,
// never for password or key files, and never in the way of the write itself.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

vi.mock('../src/main/artifacts/project-watcher', () => ({ noteOwnWrite: vi.fn() }));

import { createFileVersions, installFileVersions, neverKept, type FileVersionLimits, type FileVersionStore } from '../src/main/artifacts/file-versions';
import { artifactsChannels } from '../src/main/ipc/artifacts';
import { ReadTool } from '../src/main/harness/tools/read';
import { EditTool } from '../src/main/harness/tools/edit';
import { WriteTool } from '../src/main/harness/tools/write';
import type { ToolContext } from '../src/main/harness/tools/types';
import * as officeVersions from '../src/main/office/versions';

let root: string;
let project: string;
let userData: string;
let clock: number;
let store: FileVersionStore;
let ctx: ToolContext;

const make = (limits: Partial<FileVersionLimits> = {}) => createFileVersions(userData, { limits, now: () => clock });
const useStore = (s: FileVersionStore, sessionId = 'chat-1') => {
  ctx = { sessionId, cwd: project, signal: new AbortController().signal, readRegistry: new Map(), todos: [], services: { fileVersions: s } } as ToolContext;
};
const file = (name: string) => path.join(project, name);
const text = (name: string) => fs.readFileSync(file(name), 'utf8');
const put = (name: string, content: string) => { fs.mkdirSync(path.dirname(file(name)), { recursive: true }); fs.writeFileSync(file(name), content); };
const rewrite = async (name: string, content: string) => {
  await ReadTool.execute({ file_path: name }, ctx);
  clock += 1000;
  return WriteTool.execute({ file_path: name, content }, ctx);
};
const restore = (name: string, versionId: string, extra: { confirmed?: boolean } = {}) =>
  store.restore({ projectRoot: project, fullPath: file(name), mustStayInRoot: true, versionId, ...extra });
/** Every kept copy's content, newest first. */
const copies = async (name: string) => {
  const dirs = path.join(userData, 'file-versions');
  const found = await store.list(file(name));
  return found.versions.map((v) => {
    if (v.tooLarge) return null;
    const dir = fs.readdirSync(dirs).find((d) => fs.existsSync(path.join(dirs, d, `${v.id}.bin`)))!;
    return fs.readFileSync(path.join(dirs, dir, `${v.id}.bin`), 'utf8');
  });
};

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yc-versions-')));
  project = path.join(root, 'project');
  userData = path.join(root, 'userData');
  fs.mkdirSync(project);
  clock = Date.parse('2026-12-01T12:00:00Z');
  store = make();
  useStore(store);
});
afterEach(() => { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });

describe('a Word, spreadsheet or slides file', () => {
  // These have no "Earlier versions" button: Office's own Versions list is the one the person can open.
  it('is also listed in Office versions, and can be restored from there', async () => {
    put('plan.docx', 'PK\x03\x04 new');
    await store.keep(file('plan.docx'), Buffer.from('PK\x03\x04 old'), 'chat-1');
    const listed = await officeVersions.list(userData, file('plan.docx'));
    expect(listed.map((v) => v.reason)).toEqual(['assistant']);
    expect(await officeVersions.restore(userData, file('plan.docx'), listed[0].id)).toEqual({ ok: true });
    expect(text('plan.docx')).toBe('PK\x03\x04 old');
  });
});

describe('keeping a copy when the assistant changes a file', () => {
  it('Write over an existing file keeps what it replaced, under the chat that did it', async () => {
    put('a.txt', 'one\n');
    await rewrite('a.txt', 'two\n');
    const { versions } = await store.list(file('a.txt'));
    expect(versions.map((v) => [v.reason, v.chatId, v.bytes])).toEqual([['assistant', 'chat-1', 4]]);
    expect(await copies('a.txt')).toEqual(['one\n']);
  });

  it('Edit keeps the content from before the edit', async () => {
    put('a.txt', 'alpha\nbeta\n');
    await ReadTool.execute({ file_path: 'a.txt' }, ctx);
    await EditTool.execute({ file_path: 'a.txt', old_string: 'alpha', new_string: 'ALPHA' }, ctx);
    expect(await copies('a.txt')).toEqual(['alpha\nbeta\n']);
  });

  it('keeps nothing for a new file, an unchanged rewrite or a refused write', async () => {
    await WriteTool.execute({ file_path: 'new.txt', content: 'x\n' }, ctx);
    put('same.txt', 'x\n');
    await rewrite('same.txt', 'x\n');
    put('unread.txt', 'x\n');
    expect((await WriteTool.execute({ file_path: 'unread.txt', content: 'y\n' }, ctx)).isError).toBe(true);
    for (const n of ['new.txt', 'same.txt', 'unread.txt']) expect((await store.list(file(n))).versions).toEqual([]);
  });

  it('a copy that cannot be kept never stops or damages the write', async () => {
    fs.writeFileSync(userData, 'a file where the folder should be');
    put('a.txt', 'one\n');
    const r = await rewrite('a.txt', 'two\n');
    expect(r.isError ?? false).toBe(false);
    expect(text('a.txt')).toBe('two\n');
  });

  it('parallel Edits of one file each keep what they replaced', async () => {
    put('f.txt', 'alpha\ngamma\n');
    await ReadTool.execute({ file_path: 'f.txt' }, ctx);
    await Promise.all([
      EditTool.execute({ file_path: 'f.txt', old_string: 'alpha', new_string: 'ALPHA' }, ctx),
      EditTool.execute({ file_path: 'f.txt', old_string: 'gamma', new_string: 'GAMMA' }, ctx),
    ]);
    expect(await copies('f.txt')).toEqual(['ALPHA\ngamma\n', 'alpha\ngamma\n']);
  });
});

describe('restore', () => {
  it('puts the old content back and can itself be undone', async () => {
    put('a.txt', 'one\n');
    await rewrite('a.txt', 'two\n');
    const [first] = (await store.list(file('a.txt'))).versions;
    clock += 1000;
    expect(await restore('a.txt', first.id)).toEqual({ ok: true });
    expect(text('a.txt')).toBe('one\n');
    const after = (await store.list(file('a.txt'))).versions;
    expect(after[0].reason).toBe('before-restore');
    clock += 1000;
    expect(await restore('a.txt', after[0].id)).toEqual({ ok: true });
    expect(text('a.txt')).toBe('two\n');
  });

  it('recreates a deleted file, and the folder that went with it', async () => {
    put('notes/a.txt', 'one\n');
    await rewrite('notes/a.txt', 'two\n');
    fs.rmSync(file('notes'), { recursive: true });
    const found = await store.list(file('notes/a.txt'));
    expect(found.missing).toBe(true);
    expect(await restore('notes/a.txt', found.versions[0].id)).toEqual({ ok: true });
    expect(text('notes/a.txt')).toBe('one\n');
  });

  it('asks before changing a settings file', async () => {
    put('.claude/rules.md', 'one\n');
    await rewrite('.claude/rules.md', 'two\n');
    const [v] = (await store.list(file('.claude/rules.md'))).versions;
    expect(await restore('.claude/rules.md', v.id)).toMatchObject({ ok: false, needsConfirm: true });
    expect(text('.claude/rules.md')).toBe('two\n');
    expect(await restore('.claude/rules.md', v.id, { confirmed: true })).toEqual({ ok: true });
    expect(text('.claude/rules.md')).toBe('one\n');
  });

  it('refuses a path outside the folder, an unknown version and a damaged copy, changing nothing', async () => {
    put('a.txt', 'one\n');
    await rewrite('a.txt', 'two\n');
    const [v] = (await store.list(file('a.txt'))).versions;
    expect(await store.restore({ projectRoot: path.join(root, 'elsewhere'), fullPath: file('a.txt'), mustStayInRoot: true, versionId: v.id }))
      .toMatchObject({ ok: false });
    expect(await restore('a.txt', '../../etc/passwd')).toMatchObject({ ok: false, message: 'That version is no longer kept.' });
    const dirs = path.join(userData, 'file-versions');
    fs.writeFileSync(path.join(dirs, fs.readdirSync(dirs)[0], `${v.id}.bin`), 'o');
    expect(await restore('a.txt', v.id)).toMatchObject({ ok: false, message: expect.stringContaining('damaged') });
    expect(text('a.txt')).toBe('two\n');
  });

  it('refuses when the current content is too large to keep first', async () => {
    store = make({ maxFileBytes: 10 });
    useStore(store);
    put('a.txt', 'one\n');
    await rewrite('a.txt', 'a much longer second version\n');
    const [v] = (await store.list(file('a.txt'))).versions;
    expect(await restore('a.txt', v.id)).toMatchObject({ ok: false, message: expect.stringContaining('too large') });
    expect(text('a.txt')).toBe('a much longer second version\n');
  });

  it('waits for an Edit already in flight on the same file', async () => {
    put('a.txt', 'one\n');
    await rewrite('a.txt', 'two\n');
    const [v] = (await store.list(file('a.txt'))).versions;
    await ReadTool.execute({ file_path: 'a.txt' }, ctx);
    clock += 1000;
    const edit = EditTool.execute({ file_path: 'a.txt', old_string: 'two', new_string: 'three' }, ctx);
    const back = restore('a.txt', v.id);
    await Promise.all([edit, back]);
    expect(text('a.txt')).toBe('one\n');
    expect((await copies('a.txt'))[0]).toBe('three\n');
  });
});

describe('caps', () => {
  it('lists a change to an oversize file without a copy', async () => {
    store = make({ maxFileBytes: 3 });
    useStore(store);
    put('a.txt', 'one\n');
    await rewrite('a.txt', 'two\n');
    const { versions } = await store.list(file('a.txt'));
    expect(versions.map((v) => [v.tooLarge, v.bytes])).toEqual([[true, 4]]);
    expect(await restore('a.txt', versions[0].id)).toMatchObject({ ok: false });
  });

  it('keeps at most the per-file count, newest first', async () => {
    store = make({ maxPerFile: 2 });
    useStore(store);
    put('a.txt', '0\n');
    for (const n of ['1\n', '2\n', '3\n']) await rewrite('a.txt', n);
    expect(await copies('a.txt')).toEqual(['2\n', '1\n']);
  });

  it('drops copies older than 30 days, from the list and from disk', async () => {
    put('a.txt', 'one\n');
    await rewrite('a.txt', 'two\n');
    clock += 31 * 24 * 60 * 60 * 1000;
    expect((await store.list(file('a.txt'))).versions).toEqual([]);
    await store.pruneAll();
    expect(fs.readdirSync(path.join(userData, 'file-versions'))).toEqual([]);
  });

  it('holds the total across files, oldest first', async () => {
    store = make({ maxTotalBytes: 8 });
    useStore(store);
    for (const n of ['a.txt', 'b.txt', 'c.txt']) { put(n, `${n[0]}${n[0]}${n[0]}\n`); await rewrite(n, 'new\n'); }
    await store.pruneAll();
    expect((await store.list(file('a.txt'))).versions).toEqual([]);
    expect(await copies('b.txt')).toEqual(['bbb\n']);
    expect(await copies('c.txt')).toEqual(['ccc\n']);
  });

  // Root can read a mode-000 file, and Windows has no such mode.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('does not delete a version whose record could not be read just now', async () => {
    put('a.txt', 'one\n');
    await rewrite('a.txt', 'two\n');
    const base = path.join(userData, 'file-versions');
    const dir = path.join(base, fs.readdirSync(base)[0]);
    const record = path.join(dir, fs.readdirSync(dir).find((n) => n.endsWith('.json'))!);
    fs.chmodSync(record, 0);
    clock = Date.now() + 2 * 60 * 60 * 1000;
    await store.pruneAll();
    fs.chmodSync(record, 0o600);
    expect(fs.readdirSync(dir).sort()).toHaveLength(2);
  });

  it('follows a rename made in the app', async () => {
    put('a.txt', 'one\n');
    await rewrite('a.txt', 'two\n');
    fs.renameSync(file('a.txt'), file('b.txt'));
    await store.move(file('a.txt'), file('b.txt'));
    expect(await copies('b.txt')).toEqual(['one\n']);
  });
});

describe('password and key files are never copied', () => {
  it('knows them by name and place', () => {
    const home = os.homedir();
    for (const p of [file('.env'), file('.env.local'), file('.npmrc'), file('id_rsa'), file('server.pem'), path.join(home, '.ssh', 'config'),
      path.join(home, '.git-credentials'), path.join(home, '.claude.json'), path.join(home, '.claude', '.credentials.json'), file('.git/config')]) {
      expect(neverKept(p), p).toBe(true);
    }
    expect(neverKept(file('notes.md'))).toBe(false);
    expect(neverKept(path.join(home, '.claude', 'CLAUDE.md'))).toBe(false);
  });

  it('keeps no copy through the tools, also behind a link', async () => {
    put('.env', 'KEY=1\n');
    await rewrite('.env', 'KEY=2\n');
    expect(await store.list(file('.env'))).toMatchObject({ excluded: true, versions: [] });
    if (process.platform !== 'win32') {
      fs.symlinkSync(file('.env'), file('innocent.txt'));
      await rewrite('innocent.txt', 'KEY=3\n');
    }
    expect(fs.existsSync(path.join(userData, 'file-versions'))).toBe(false);
  });
});

// The whole road the file view takes: a tool write, then the two channels the dialog calls.
describe('the file view’s channels', () => {
  const call = async (name: string, payload: object) =>
    (artifactsChannels.find((c) => c.name === name)!.handler as (p: object, ctx: object) => Promise<any>)(payload, { desktop: { sendToWindows: () => {} } });

  it('lists what a Write replaced, puts it back, and keeps the list through a rename', async () => {
    useStore(installFileVersions(userData));
    put('notes.md', 'mine\n');
    await rewrite('notes.md', 'the assistant’s\n');

    const listed = await call('artifacts:versions', { projectRoot: project, artifactId: 'notes.md' });
    expect(listed).toMatchObject({ ok: true, missing: false, excluded: false });
    expect(listed.versions).toHaveLength(1);
    expect(listed.versions[0]).not.toHaveProperty('chatId');

    expect(await call('artifacts:restore-version', { projectRoot: project, artifactId: 'notes.md', versionId: listed.versions[0].id })).toEqual({ ok: true });
    expect(text('notes.md')).toBe('mine\n');
    expect((await call('artifacts:versions', { projectRoot: project, artifactId: 'notes.md' })).versions.map((v: any) => v.reason))
      .toEqual(['before-restore', 'assistant']);

    // A path that climbs out of the folder is refused and writes nothing.
    expect(await call('artifacts:restore-version', { projectRoot: project, artifactId: '../outside.md', versionId: listed.versions[0].id }))
      .toMatchObject({ ok: false });
    expect(fs.existsSync(path.join(root, 'outside.md'))).toBe(false);
  });
});
