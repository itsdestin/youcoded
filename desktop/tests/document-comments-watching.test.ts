// Watching for comment changes: a change to the file that holds a document's comments (its sidecar, or a Word/Excel file
// itself) is reported once, as the SOURCE file's path with its project; watches are shared by reference.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { makeRoot, writeUntilSeen } from './helpers/doc-comments-rig';
import {
  watchComments, unwatchComments, initDocCommentsWatcher, dropDocCommentsSubscriber,
  __resetDocCommentsWatcherForTest,
} from '../src/main/doc-comments/doc-comments-watcher';
import { resolveWatchTarget, type CommentsWatchTarget } from '../src/main/doc-comments/doc-comments-store';

describe('the comments watch', () => {
  let root: string;
  let done: () => Promise<void>;
  let commentsDir: string;
  let changes: string[];
  let withRoot: Array<{ path: string; projectRoot: string | undefined }>;
  const sidecar = (dir: string, name: string) => async (n: number) => {
    const file = path.join(dir, name);
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, JSON.stringify({ version: 1, comments: [], n }));
  };
  const heard = (p: string) => () => changes.includes(p);
  // settle: longer than the 300ms quiet wait and the look after it, for "nothing more arrived" checks.
  const settle = () => new Promise((r) => setTimeout(r, 1200));
  const targetOf = async (name: string, projectRoot?: string): Promise<CommentsWatchTarget> => {
    const r = await resolveWatchTarget({ path: name, projectRoot });
    if (!r.ok) throw new Error(r.error);
    return r.target;
  };

  beforeEach(async () => {
    ({ root, done } = await makeRoot('ycd-comments-watch-'));
    commentsDir = path.join(root, '.youcoded', 'comments');
    await fs.promises.mkdir(commentsDir, { recursive: true });
    changes = []; withRoot = [];
    initDocCommentsWatcher((sourcePath, projectRoot) => { changes.push(sourcePath); withRoot.push({ path: sourcePath, projectRoot }); });
  });
  afterEach(async () => { __resetDocCommentsWatcherForTest(); await done(); });

  it('a first comment is noticed though its folder does not exist yet, as the source file\'s relative path with its project, one push per burst', async () => {
    await fs.promises.rm(path.join(root, '.youcoded'), { recursive: true });
    const target = await targetOf('docs/../docs/plan.md', root);
    watchComments(target, 1);
    // settle: watching must not make the folder itself.
    await settle();
    expect(fs.existsSync(path.join(root, '.youcoded'))).toBe(false);
    await writeUntilSeen(sidecar(commentsDir, 'docs/plan.md.json'), heard('docs/plan.md'));
    expect(withRoot[0]).toEqual({ path: 'docs/plan.md', projectRoot: root }); // the renderer keys by (root, path)
    // settle: the look that follows the first one must be over before counting.
    await settle();
    changes = [];
    for (let i = 0; i < 4; i++) await sidecar(commentsDir, 'docs/plan.md.json')(i);
    await sidecar(commentsDir, 'docs/other.md.json')(0);
    await vi.waitFor(() => expect(changes).toContain('docs/plan.md'));
    // settle (negative assertion): one push for the burst, none for another file's comments.
    await settle();
    expect(changes).toEqual(['docs/plan.md']);
    unwatchComments(target, 1);
  });

  it('a watch is shared by reference: it survives one unsubscribe and closes after the last (an explicit unwatch or a crashed window)', async () => {
    const target = await targetOf('shared.md', root);
    watchComments(target, 1); watchComments(target, 2);
    unwatchComments(target, 1);
    await writeUntilSeen(sidecar(commentsDir, 'shared.md.json'), heard('shared.md'));
    dropDocCommentsSubscriber(2); // a crashed window never sends unwatch
    changes = [];
    await sidecar(commentsDir, 'shared.md.json')(99);
    // settle (negative assertion): with no subscriber left nothing may be reported.
    await settle();
    expect(changes).toEqual([]);
  });

  it('a loose file\'s watch reports the caller-given source path with no project', async () => {
    const sidecarPath = path.join(root, 'loose.json');
    const target: CommentsWatchTarget = { file: sidecarPath, sourcePath: '/abs/path/to/loose-file.md', projectRoot: undefined };
    watchComments(target, 1);
    await writeUntilSeen((n) => fs.promises.writeFile(sidecarPath, JSON.stringify({ version: 1, comments: [], n })), heard('/abs/path/to/loose-file.md'));
    expect(withRoot.find((c) => c.path === '/abs/path/to/loose-file.md')?.projectRoot).toBeUndefined();
    unwatchComments(target, 1);
  });

  // A Word/Excel file has no sidecar, so its OWN bytes are watched. Whoever writes them — this app's atomic rename, the
  // assistant's queued write (same rename, with a backup), or a colleague saving in place — settles into ONE push.
  it.each([
    ['this app\'s own atomic write', 'direct-write.xlsx', async (p: string) => { await fs.promises.writeFile(`${p}.tmp`, 'mutated'); await fs.promises.rename(`${p}.tmp`, p); }],
    ['the assistant\'s queued write (backup, then atomic write)', 'queue-applied.docx', async (p: string) => { await fs.promises.copyFile(p, `${p}.bak`); await fs.promises.writeFile(`${p}.tmp`, 'mutated'); await fs.promises.rename(`${p}.tmp`, p); }],
    ['a colleague\'s save in place', 'external-save.docx', async (p: string) => { await fs.promises.writeFile(p, 'mutated bytes (external save)'); }],
  ])('a Word/Excel file changed by %s settles into exactly one push, carrying its project', async (_who, name, write) => {
    await fs.promises.writeFile(path.join(root, name), 'original bytes');
    const target = await targetOf(name, root);
    watchComments(target, 1);
    await writeUntilSeen((n) => fs.promises.writeFile(path.join(root, name), `attempt ${n}`), heard(name));
    expect(withRoot.find((c) => c.path === name)?.projectRoot).toBe(root);
    // settle: the look that follows the first one must be over before counting.
    await settle();
    changes = [];
    await write(path.join(root, name));
    await vi.waitFor(() => expect(changes).toContain(name));
    // settle (negative assertion): the write must not echo as a second push.
    await settle();
    expect(changes.filter((p) => p === name)).toHaveLength(1);
    unwatchComments(target, 1);
  });
});
