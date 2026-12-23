// A file a command deletes keeps a copy first, is listed as deleted, and can be put back.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createFileVersions } from '../src/main/artifacts/file-versions';
import { recordDeletedFiles } from '../src/main/artifacts/record-deleted';
import { listSessionFiles } from '../src/main/artifacts/read-service';
import { BashTool } from '../src/main/harness/tools/bash';
import { copyBeforeDelete, namedDeleteTargets } from '../src/main/harness/tools/delete-safety-copy';
import type { ToolContext } from '../src/main/harness/tools/types';

let tmp: string;
let work: string;
let store: ReturnType<typeof createFileVersions>;
beforeEach(async () => {
  tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'yc-del-')));
  work = path.join(tmp, 'work');
  await fs.mkdir(path.join(work, 'photos', 'node_modules', 'x'), { recursive: true });
  await fs.writeFile(path.join(work, 'shopping.md'), 'mint\n');
  await fs.writeFile(path.join(work, 'photos', 'beds.jpg'), 'jpg');
  await fs.writeFile(path.join(work, 'photos', 'node_modules', 'x', 'a.js'), 'a');
  await fs.writeFile(path.join(work, '.env'), 'SECRET=1');
  store = createFileVersions(path.join(tmp, 'userData'));
});
afterEach(async () => { await fs.rm(tmp, { recursive: true, force: true }); });

const ctx = (keep = true): ToolContext => ({
  sessionId: 'chat1', cwd: work, signal: new AbortController().signal, readRegistry: new Map(), todos: [], toolCallId: 't1',
  services: {
    fileVersions: {
      keep: async (p: string, b: Buffer, s: string, reason?: 'deleted') => (keep ? store.keep(p, b, s, reason) : false),
      recordDeleted: (root: string, files: string[], s: string) => recordDeletedFiles(root, s, files, path.join(tmp, 'claude')),
    },
  },
} as unknown as ToolContext);

describe.skipIf(process.platform === 'win32')('a delete command', () => {
  it('keeps copies, lists the files as deleted and they can be put back', async () => {
    const r = await BashTool.execute({ command: 'rm shopping.md && rm -rf photos .env' }, ctx());
    expect(r.isError).toBeFalsy();
    await expect(fs.access(path.join(work, 'shopping.md'))).rejects.toThrow();
    expect(r.text).toContain('Kept a copy of 2 deleted files');
    expect(r.text).toContain('node_modules and .git folders are not copied.');
    expect(r.text).toContain('Some deleted files have no copy');
    expect(r.text.trimEnd().endsWith(']')).toBe(true);

    const listed = (await listSessionFiles('chat1', work)).artifacts;
    expect(listed.map((a) => [a.path, a.status]).sort()).toEqual([['photos/beds.jpg', 'deleted'], ['shopping.md', 'deleted']]);

    const found = await store.list(path.join(work, 'photos', 'beds.jpg'));
    expect(found.versions[0].reason).toBe('deleted');
    const back = await store.restore({ projectRoot: work, fullPath: path.join(work, 'photos', 'beds.jpg'), mustStayInRoot: true, versionId: found.versions[0].id });
    expect(back).toEqual({ ok: true });
    expect(await fs.readFile(path.join(work, 'photos', 'beds.jpg'), 'utf8')).toBe('jpg');
  });

  it('claims nothing when the copy fails, and the command still runs', async () => {
    const r = await BashTool.execute({ command: 'rm shopping.md' }, ctx(false));
    expect(r.text).not.toContain('Kept a copy');
    await expect(fs.access(path.join(work, 'shopping.md'))).rejects.toThrow();
    expect((await listSessionFiles('chat1', work)).artifacts).toEqual([]);
  });

  it('claims nothing for a command that did not delete', async () => {
    const r = await BashTool.execute({ command: 'rm --no-such-flag shopping.md' }, ctx());
    expect(r.text).not.toContain('Kept a copy');
    expect((await listSessionFiles('chat1', work)).artifacts).toEqual([]);
  });

  it('still runs when a name is not a usable pattern', async () => {
    const r = await BashTool.execute({ command: 'rm -f [z-a] ; rm shopping.md' }, ctx());
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain('Kept a copy of 1 deleted file:');
    await expect(fs.access(path.join(work, 'shopping.md'))).rejects.toThrow();
  });

  it('never copies git data', async () => {
    await fs.mkdir(path.join(work, 'repo', '.git'), { recursive: true });
    await fs.writeFile(path.join(work, 'repo', '.git', 'config'), 'x');
    await fs.writeFile(path.join(work, 'repo', 'a.txt'), 'a');
    const kept: string[] = [];
    const copy = await copyBeforeDelete(namedDeleteTargets('rm -rf repo', { cwd: work, home: tmp }),
      async (f) => { kept.push(path.basename(f)); return true; });
    expect(kept).toEqual(['a.txt']);
    await fs.rm(path.join(work, 'repo'), { recursive: true });
    expect((await copy.settle()).skippedInternal).toBe(true);
  });

  it('follows cd and wildcards', async () => {
    const targets = namedDeleteTargets('cd photos && rm *.jpg', { cwd: work, home: tmp });
    const kept: string[] = [];
    const copy = await copyBeforeDelete(targets, async (f) => { kept.push(path.basename(f)); return true; });
    expect(kept).toEqual(['beds.jpg']);
    expect((await copy.settle()).deleted).toEqual([]);
  });

  it('reads only what the text names', () => {
    const at = (c: string) => namedDeleteTargets(c, { cwd: '/w', home: '/h' }).map((t) => t.path);
    expect(at('rm -rf "$DIR" $(pwd)/x')).toEqual([]);
    expect(at('echo rm a; git rm b')).toEqual([]);
    expect(at("sudo rm ~/n.txt; sh -c 'unlink b'")).toEqual(['/h/n.txt', '/w/b']);
    expect(at('cd "$X" && rm c')).toEqual([]);
  });

  it('stops at its limits and says so', async () => {
    const copy = await copyBeforeDelete(namedDeleteTargets('rm shopping.md photos/beds.jpg', { cwd: work, home: tmp }),
      async () => true, { maxFiles: 1 });
    await fs.rm(path.join(work, 'shopping.md'));
    await fs.rm(path.join(work, 'photos'), { recursive: true });
    const r = await copy.settle();
    expect(r.deleted).toHaveLength(1);
    expect(r.uncopied).toBe(1);
  });
});
