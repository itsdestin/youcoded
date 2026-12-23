// Comments on a plain file are filed under its path, so a rename or a move in the app has to take them along.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { addComment, listComments } from '../src/main/doc-comments/doc-comments-store';
import { artifactsChannels } from '../src/main/ipc/artifacts';
import { IPC } from '../src/shared/backend-contract';

let root: string;
let outside: string;
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ycd-comment-move-')));
  outside = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ycd-comment-move-src-')));
});
afterEach(() => { for (const d of [root, outside]) fs.rmSync(d, { recursive: true, force: true }); });

const handler = (name: string) => (artifactsChannels.find((c) => c.name === name) as any).handler;
const ctx = { door: 'desktop', desktop: { sendToWindows: vi.fn(), sessionRoots: () => [] }, runtime: { sessionState: { sessionIdMap: new Map() } } };
const write = (p: string, text = 'words') => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
const comment = (p: string, projectRoot?: string) => addComment({
  path: p, projectRoot, selector: { type: 'text', quote: 'words', prefix: '', suffix: '' } as any, text: 'fix this', author: 'user',
});
const paths = async (p: string, projectRoot?: string) => {
  const res = await listComments({ path: p, projectRoot });
  if (!res.ok) throw new Error(res.error);
  return res.comments.map((c) => c.path);
};

describe('renaming a file in the app', () => {
  it('takes its comments to the new name, and leaves none for a new file with the old one', async () => {
    write(path.join(root, 'docs/notes.md'));
    await comment('docs/notes.md', root);
    const res = await handler(IPC.ARTIFACTS_RENAME)({ projectRoot: root, artifactId: 'docs/notes.md', newName: 'plan' }, ctx);
    expect(res.ok).toBe(true);
    expect(await paths('docs/plan.md', root)).toEqual(['docs/plan.md']);
    write(path.join(root, 'docs/notes.md'));
    expect(await paths('docs/notes.md', root)).toEqual([]);
  });

  it('takes the comments kept for a file outside any project', async () => {
    write(path.join(root, 'loose.md'));
    await comment(path.join(root, 'loose.md'));
    await handler(IPC.ARTIFACTS_RENAME)({ projectRoot: root, artifactId: 'loose.md', newName: 'kept' }, ctx);
    expect(await paths(path.join(root, 'kept.md'))).toEqual([path.join(root, 'kept.md')]);
    expect(await paths(path.join(root, 'loose.md'))).toEqual([]);
  });

  it('never writes over comments the new name already has', async () => {
    write(path.join(root, 'b.md'));
    await comment('b.md', root);
    fs.rmSync(path.join(root, 'b.md'));
    write(path.join(root, 'a.md'));
    await comment('a.md', root);
    await comment('a.md', root);
    await handler(IPC.ARTIFACTS_RENAME)({ projectRoot: root, artifactId: 'a.md', newName: 'b' }, ctx);
    expect(await paths('b.md', root)).toEqual(['b.md']);
    expect(await paths('a.md', root)).toEqual(['a.md', 'a.md']);
  });
});

describe('moving a file into a project', () => {
  it('takes its comments into that project', async () => {
    const source = path.join(outside, 'draft.md');
    write(source);
    await comment(source);
    const res = await handler(IPC.ARTIFACTS_IMPORT_FILE)(
      { projectRoot: root, sourcePath: source, destDir: root, opts: { mode: 'move', onCollision: 'keep-both' } }, ctx);
    expect(res.ok).toBe(true);
    expect(await paths('draft.md', root)).toEqual(['draft.md']);
    expect(await paths(source)).toEqual([]);
  });

  it('takes them from the project it was in before', async () => {
    write(path.join(outside, 'draft.md'));
    await comment('draft.md', outside);
    await handler(IPC.ARTIFACTS_IMPORT_FILE)(
      { projectRoot: root, sourcePath: path.join(outside, 'draft.md'), destDir: root, opts: { mode: 'move', onCollision: 'keep-both' } }, ctx);
    expect(await paths('draft.md', root)).toEqual(['draft.md']);
    expect(await paths('draft.md', outside)).toEqual([]);
  });

  it('leaves them with the original on a copy', async () => {
    const source = path.join(outside, 'draft.md');
    write(source);
    await comment(source);
    await handler(IPC.ARTIFACTS_IMPORT_FILE)(
      { projectRoot: root, sourcePath: source, destDir: root, opts: { mode: 'copy', onCollision: 'keep-both' } }, ctx);
    expect(await paths(source)).toEqual([source]);
    expect(await paths('draft.md', root)).toEqual([]);
  });
});
