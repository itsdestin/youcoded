// How a document's comments are kept and found: the JSON sidecar next to a project (or the per-machine loose-file store),
// where a comment's quote lands again after the text moved, what the folder watch is pointed at, and the clean-up when a
// chat that deployed a comments tool ends.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { createHash } from 'crypto';
import { EventEmitter } from 'events';
import { textQuote, makeRoot, exists } from './helpers/doc-comments-rig';
import {
  listComments, addComment, replyToComment, resolveComment, reopenComment, moveComment, resolveWatchTarget,
  editComment, editReply, deleteComment, deleteReply,
} from '../src/main/doc-comments/doc-comments-store';
import { resolveSelector, resolveCellSelector, cellSelectorKey } from '../src/shared/doc-comments-anchor';
import { wireDocCommentsSessionLifecycle } from '../src/main/doc-comments/session-lifecycle';
import type { CellSelector, CommentReply, CommentsSidecarFile, TextQuoteSelector } from '../src/shared/doc-comments-types';

const quote = (o: Partial<TextQuoteSelector>): TextQuoteSelector => ({ type: 'TextQuoteSelector', exact: '', prefix: '', suffix: '', occurrence: 0, ...o });

describe('where a comment\'s quote lands again after the text changed', () => {
  const PAD = ' filler filler completely unrelated padding text ';
  // `want` is the exact text the answer must cover; `at` locates it (the indexOf of a longer string it sits in).
  const cases: Array<{ name: string; text: string; sel: TextQuoteSelector; at: string; want: string }> = [
    { name: 'a unique quote with matching context', text: 'The quick brown fox jumps over the lazy dog.', sel: quote({ exact: 'brown fox', prefix: 'quick ', suffix: ' jumps' }), at: 'brown fox', want: 'brown fox' },
    // prefix/suffix only choose among SEVERAL candidates; they never gate a single, unique match.
    { name: 'a unique quote whose recorded neighbours no longer exist anywhere', text: 'Totally different neighbors now: TARGET word here.', sel: quote({ exact: 'TARGET word', prefix: 'stale prefix ', suffix: ' stale suffix' }), at: 'TARGET word', want: 'TARGET word' },
    { name: 'a repeated phrase: the occurrence with the closest surroundings', text: 'xa PHRASE ax and later yb PHRASE by and later zc PHRASE cz.', sel: quote({ exact: 'PHRASE', prefix: 'yb ', suffix: ' by' }), at: 'yb PHRASE by', want: 'PHRASE' },
    { name: 'different internal spacing than the document', text: 'Line one.\n  Line   two continues here.\nLine three.', sel: quote({ exact: 'Line two continues', prefix: 'one.\n  ', suffix: ' here' }), at: 'Line   two continues', want: 'Line   two continues' },
    // `occurrence` 7 names a match that never existed in THIS document: never clamped to "the last".
    { name: 'an occurrence number past the end', text: 'nope TARGET wrongctx here.' + PAD + 'yes TARGET rightctx appears finally.', sel: quote({ exact: 'TARGET', prefix: 'yes ', suffix: ' rightctx', occurrence: 7 }), at: 'yes TARGET rightctx', want: 'TARGET' },
    { name: 'a genuine tie goes to the earlier position', text: 'ppp TARGET qqq between two identical blocks ppp TARGET qqq', sel: quote({ exact: 'TARGET', prefix: 'ppp ', suffix: ' qqq' }), at: 'TARGET', want: 'TARGET' },
    { name: 'a past-the-end occurrence AND a tie', text: 'xxx TARGET yyy' + PAD + 'ppp TARGET qqq more filler ppp TARGET qqq end.', sel: quote({ exact: 'TARGET', prefix: 'ppp ', suffix: ' qqq', occurrence: 99 }), at: 'ppp TARGET qqq', want: 'TARGET' },
    // Without the clamp a negative slice start reads the document's TAIL, so the decoy below would win.
    { name: 'a quote at the very start (prefix window clamped at 0)', text: 'TARGET222222' + PAD + '000000TARGET333333', sel: quote({ exact: 'TARGET', prefix: '111111', suffix: '222222' }), at: 'TARGET222222', want: 'TARGET' },
    { name: 'a quote at the very end (suffix window clamped at the end)', text: '000000TARGET111111' + PAD + 'PREFIXTARGET', sel: quote({ exact: 'TARGET', prefix: 'PREFIX', suffix: 'SUFFIX' }), at: 'PREFIXTARGET', want: 'TARGET' },
  ];
  it.each(cases)('$name', ({ text, sel, at, want }) => {
    // The decoys put the same word elsewhere; the answer is the one inside `at`, found as the LAST match of `want` within it.
    const start = text.indexOf(at) + at.lastIndexOf(want);
    expect(resolveSelector(text, sel)).toEqual({ start, end: start + want.length });
  });

  it('a quote with no occurrence at all is detached; a cell is anchored only while the cell is present', () => {
    expect(resolveSelector('Nothing here matches.', quote({ exact: 'nonexistent phrase' }))).toBe('detached');
    const sel: CellSelector = { type: 'CellSelector', cell: 'C4', sheet: 'Sheet1' };
    expect(resolveCellSelector(sel, new Set())).toBe('detached');
    expect(resolveCellSelector(sel, new Set([cellSelectorKey(sel)]))).toBe('anchored');
    expect(resolveCellSelector({ type: 'CellSelector', cell: 'A1' }, new Set(['A1']))).toBe('anchored'); // no sheet: the bare cell is the key
  });

  it('finds the right one of 50 copies of a 20 KB quote without scoring all 20 KB each time', () => {
    const big = 'Q'.repeat(20_000);
    const text = Array.from({ length: 50 }, (_, i) => `PRE${i}--${big}--POST${i}`).join(' filler filler filler ');
    const sel = quote({ exact: big, prefix: 'PRE37--', suffix: '--POST37' });
    const start = text.indexOf(`PRE37--${big}--POST37`) + 'PRE37--'.length;
    const cpu = process.cpuUsage();
    const result = resolveSelector(text, sel);
    const used = process.cpuUsage(cpu); // CPU time, never wall clock: a loaded machine must not make this flaky
    expect((used.user + used.system) / 1000).toBeLessThan(5_000); // the unbounded version took seconds to minutes
    expect(result).toEqual({ start, end: start + big.length });
  });
});

describe('the sidecar store', () => {
  let root: string;
  let done: () => Promise<void>;
  beforeEach(async () => { ({ root, done } = await makeRoot('ycd-doc-comments-')); });
  afterEach(() => done());

  const sidecarOf = (rel: string) => path.join(root, '.youcoded', 'comments', 'docs', `${rel}.json`);
  const readSidecar = async (p: string): Promise<CommentsSidecarFile> => JSON.parse(await fs.promises.readFile(p, 'utf8'));
  const TEXT = textQuote('hello', ' world');
  const base = { path: 'docs/plan.md' };
  async function seed(text: string) {
    const added = await addComment({ ...base, projectRoot: root, selector: TEXT, text, author: 'user' });
    if (!added.ok) throw new Error('setup');
    return added;
  }
  async function reply(id: string, text: string, author: 'user' | 'assistant' = 'user') {
    const r = await replyToComment({ ...base, projectRoot: root, id, text, author });
    if (!r.ok) throw new Error('setup');
    return r.reply;
  }

  it('add, reply, resolve, reopen, move, edit and delete leave exactly the record a person would expect on disk', async () => {
    expect(await listComments({ ...base, projectRoot: root })).toEqual({ ok: true, comments: [] }); // no sidecar yet: empty, not an error
    const added = await seed('Can we cut this?');
    let onDisk = await readSidecar(sidecarOf('plan.md'));
    expect(onDisk.version).toBe(1);
    expect(onDisk.comments[0]).toMatchObject({ id: added.id, text: 'Can we cut this?', resolved: false, history: [] });

    const r1 = await reply(added.id, 'Yes', 'assistant');
    expect(r1).toEqual({ id: `${added.id}-r1`, author: 'assistant', text: 'Yes', createdAt: expect.any(Number) });
    expect(await resolveComment({ ...base, projectRoot: root, id: added.id, by: 'assistant' })).toEqual({ ok: true });
    expect((await readSidecar(sidecarOf('plan.md'))).comments[0].resolved).toBe(true);
    expect(await reopenComment({ ...base, projectRoot: root, id: added.id, by: 'user' })).toEqual({ ok: true });
    onDisk = await readSidecar(sidecarOf('plan.md'));
    // Both events survive (the full audit trail), not just the latest state.
    expect(onDisk.comments[0].history).toEqual([{ by: 'assistant', at: expect.any(Number), action: 'resolved' }, { by: 'user', at: expect.any(Number), action: 'reopened' }]);
    expect(onDisk.comments[0].resolved).toBe(false);

    const movedTo = textQuote('moved');
    expect(await moveComment({ ...base, projectRoot: root, id: added.id, newSelector: movedTo })).toEqual({ ok: true });
    expect(await editComment({ ...base, projectRoot: root, id: added.id, text: 'rewritten' })).toEqual({ ok: true });
    onDisk = await readSidecar(sidecarOf('plan.md'));
    expect(onDisk.comments[0].selector).toEqual(movedTo);
    expect(onDisk.comments[0].text).toBe('rewritten');
    expect(Object.keys(onDisk.comments[0])).not.toEqual(expect.arrayContaining(['edited'])); // no "edited" marker is kept anywhere
    expect(Object.keys(onDisk.comments[0])).not.toEqual(expect.arrayContaining(['editedAt']));

    // Deleting a thread's first comment deletes the whole thread; other threads survive.
    const other = await addComment({ ...base, projectRoot: root, selector: textQuote('other'), text: 'unrelated', author: 'user' });
    if (!other.ok) throw new Error('setup');
    expect(await deleteComment({ ...base, projectRoot: root, id: added.id })).toEqual({ ok: true });
    expect((await readSidecar(sidecarOf('plan.md'))).comments.map((c) => c.id)).toEqual([other.id]);
  });

  it('editing or deleting ONE reply leaves the parent and the other replies alone, and a reply added after a middle delete gets an unused id', async () => {
    const added = await seed('root');
    const one = await reply(added.id, 'one'); const two = await reply(added.id, 'two'); const three = await reply(added.id, 'three');
    const edited = await editReply({ ...base, projectRoot: root, id: added.id, replyId: two.id, text: 'two, edited' });
    expect(edited).toEqual({ ok: true, reply: { id: two.id, author: 'user', text: 'two, edited', createdAt: expect.any(Number) } });
    expect((await readSidecar(sidecarOf('plan.md'))).comments[0].text).toBe('root');
    expect(await deleteReply({ ...base, projectRoot: root, id: added.id, replyId: two.id })).toEqual({ ok: true });
    // Ids were once "<comment>-r<count+1>", so after r2 was deleted the next reply was ALSO r3: editing it changed the old one.
    const four = await reply(added.id, 'four');
    expect([one.id, three.id]).not.toContain(four.id);
    await editReply({ ...base, projectRoot: root, id: added.id, replyId: four.id, text: 'four, edited' });
    await deleteReply({ ...base, projectRoot: root, id: added.id, replyId: four.id });
    expect((await readSidecar(sidecarOf('plan.md'))).comments[0].replies.map((r: CommentReply) => r.text)).toEqual(['one', 'three']);
  });

  it('every action on an id the file does not have is refused without creating a sidecar', async () => {
    const miss = { ...base, projectRoot: root, id: 'c-missing' };
    for (const result of [
      await replyToComment({ ...miss, text: 'x', author: 'user' }), await editComment({ ...miss, text: 'x' }), await deleteComment(miss),
      await resolveComment({ ...miss, by: 'user' }), await deleteReply({ ...miss, replyId: 'c-missing-r1' }),
    ]) expect(result).toEqual({ ok: false, error: 'comment-not-found' });
    expect(await exists(sidecarOf('plan.md'))).toBe(false);
    const added = await seed('root');
    expect(await deleteReply({ ...base, projectRoot: root, id: added.id, replyId: `${added.id}-r9` })).toEqual({ ok: false, error: 'comment-not-found' });
  });

  it('a corrupt or newer-version sidecar is refused on read and on write, and never overwritten', async () => {
    for (const [name, content] of [['broken.md', '{ not valid json'], ['future.md', JSON.stringify({ version: 2, comments: [] })]]) {
      const p = sidecarOf(name);
      await fs.promises.mkdir(path.dirname(p), { recursive: true });
      await fs.promises.writeFile(p, content);
      expect(await listComments({ path: `docs/${name}`, projectRoot: root })).toEqual({ ok: false, error: 'sidecar-corrupt' });
      // Refusing means refusing: not repairing it into a fresh empty sidecar and losing what was there.
      expect(await addComment({ path: `docs/${name}`, projectRoot: root, selector: TEXT, text: 'x', author: 'user' })).toEqual({ ok: false, error: 'sidecar-corrupt' });
      expect(await fs.promises.readFile(p, 'utf8')).toBe(content);
    }
  });

  it('a caller-supplied id is used, a missing one is minted, a badly shaped or already-used one is refused (and the first comment survives)', async () => {
    const id = 'c-11111111-2222-4333-8444-555555555555';
    expect(await addComment({ ...base, projectRoot: root, selector: TEXT, text: 'first', author: 'user', id })).toEqual({ ok: true, id });
    const minted = await addComment({ path: 'docs/other.md', projectRoot: root, selector: TEXT, text: 'x', author: 'user' });
    expect(minted.ok && minted.id).toMatch(/^c-[0-9a-f-]{36}$/i);
    expect(await addComment({ path: 'docs/id3.md', projectRoot: root, selector: TEXT, text: 'x', author: 'user', id: 'not-a-real-id' })).toEqual({ ok: false, error: 'invalid-id' });
    expect(await addComment({ ...base, projectRoot: root, selector: TEXT, text: 'second', author: 'user', id })).toEqual({ ok: false, error: 'duplicate-id' });
    expect((await readSidecar(sidecarOf('plan.md'))).comments.map((c) => c.text)).toEqual(['first']);
  });

  it('a file with no project folder keeps its comments under ~/.youcoded/loose-file-comments, and a relative path is refused', async () => {
    const loose = path.join(root, 'standalone.md');
    expect((await addComment({ path: loose, selector: TEXT, text: 'hi', author: 'user' })).ok).toBe(true);
    const hash = createHash('sha256').update(path.resolve(loose)).digest('hex');
    // os.homedir() is the suite-wide test sandbox, so this cannot touch the developer's real home.
    expect((await readSidecar(path.join(os.homedir(), '.youcoded', 'loose-file-comments', `${hash}.json`))).comments[0].text).toBe('hi');
    expect(await exists(path.join(root, '.youcoded', 'comments', 'standalone.md.json'))).toBe(false);
    // A relative path would resolve against the process folder, which means nothing here.
    expect(await addComment({ path: 'relative/standalone.md', selector: TEXT, text: 'x', author: 'user' })).toEqual({ ok: false, error: 'path-not-absolute' });
  });

  it('keeps every comment inside the project: climbs, absolute paths, shortcuts out and a 250-folder chain are refused, an ordinary path is not', async () => {
    const add = (p: string) => addComment({ path: p, projectRoot: root, selector: TEXT, text: 'x', author: 'user' });
    const outside = path.join(os.tmpdir(), `ycd-outside-${process.pid}.txt`);
    await fs.promises.writeFile(outside, 'x');
    try {
      expect(await add('../../../../../../etc/passwd')).toEqual({ ok: false, error: 'path-outside-project' });
      expect(await add(outside)).toEqual({ ok: false, error: 'path-outside-project' }); // absolute: never silently clamped into the project
    } finally { await fs.promises.rm(outside, { force: true }); }
    // Fail closed when containment cannot be proven, rather than walking forever.
    expect(await add(path.join(...Array.from({ length: 250 }, (_, i) => `level${i}`), 'file.md'))).toEqual({ ok: false, error: 'path-outside-project' });
    expect((await add('src/app.ts')).ok).toBe(true);

    const out = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-doc-comments-outside-'));
    const linked = path.join(os.tmpdir(), `ycd-doc-comments-linked-${process.pid}`);
    try {
      await fs.promises.writeFile(path.join(out, 'secret.md'), 'x');
      await fs.promises.symlink(path.join(out, 'secret.md'), path.join(root, 'notes.md'));
      // Only the real location catches this: every string check on 'notes.md' passes.
      expect(await add('notes.md')).toEqual({ ok: false, error: 'path-outside-project' });

      // A link OUTSIDE the project that points back INSIDE it: contained, but the sidecar must still land under
      // .youcoded/comments (once it was placed from the unresolved `..` segments, outside the folder).
      await fs.promises.mkdir(path.join(root, 'subdir'));
      await fs.promises.writeFile(path.join(root, 'subdir', 'file.md'), 'hello');
      await fs.promises.symlink(path.join(root, 'subdir'), linked, 'dir');
      expect((await add(path.join('..', path.basename(linked), 'file.md'))).ok).toBe(true);
      expect((await readSidecar(path.join(root, '.youcoded', 'comments', 'subdir', 'file.md.json'))).comments).toHaveLength(1);
    } catch (e: any) { if (e?.code !== 'EPERM') throw e; } finally {
      await fs.promises.rm(out, { recursive: true, force: true }); await fs.promises.rm(linked, { force: true });
    }
  });

  it('writers racing each other lose nothing: first-ever sidecar, a burst of replies, and two aliases of one project', async () => {
    const args = { path: 'docs/race.md', projectRoot: root, selector: TEXT, author: 'user' as const };
    const [a, b] = await Promise.all([addComment({ ...args, text: 'first' }), addComment({ ...args, text: 'second' })]);
    expect([a.ok, b.ok]).toEqual([true, true]);
    expect((await readSidecar(sidecarOf('race.md'))).comments.map((c) => c.text).sort()).toEqual(['first', 'second']);

    const added = await addComment({ path: 'docs/burst.md', projectRoot: root, selector: TEXT, text: 'root', author: 'user' });
    if (!added.ok) throw new Error('setup');
    await Promise.all(Array.from({ length: 5 }, (_, i) => replyToComment({ path: 'docs/burst.md', projectRoot: root, id: added.id, text: `reply-${i}`, author: 'assistant' })));
    const replies = (await readSidecar(sidecarOf('burst.md'))).comments[0].replies;
    expect(new Set(replies.map((r) => r.id)).size).toBe(5); // all five landed, none overwrote another

    // The lock is named from the project root only (never the not-yet-existing leaf), so an alias shares it.
    const alias = path.join(os.tmpdir(), `ycd-doc-comments-alias-${process.pid}`);
    try {
      await fs.promises.symlink(root, alias, 'dir');
      await Promise.all([
        addComment({ path: 'docs/alias-race.md', projectRoot: root, selector: TEXT, text: 'via-root', author: 'user' }),
        addComment({ path: 'docs/alias-race.md', projectRoot: alias, selector: TEXT, text: 'via-alias', author: 'user' }),
      ]);
      expect((await readSidecar(sidecarOf('alias-race.md'))).comments.map((c) => c.text).sort()).toEqual(['via-alias', 'via-root']);
    } catch (e: any) { if (e?.code !== 'EPERM') throw e; } finally { await fs.promises.rm(alias, { force: true }); }
  });

  it('a Word/Excel file is watched by its own bytes, a plain file by its own sidecar, and unsafe targets are refused', async () => {
    const abs = path.join(root, 'report.docx');
    await fs.promises.writeFile(abs, 'not a real docx, just needs to exist');
    const doc = await resolveWatchTarget({ path: 'report.docx', projectRoot: root });
    expect(doc.ok && doc.target).toEqual({ file: await fs.promises.realpath(abs), sourcePath: 'report.docx', projectRoot: root });
    const plain = await resolveWatchTarget({ path: 'notes.md', projectRoot: root });
    expect(plain.ok && plain.target.file).toBe(path.join(await fs.promises.realpath(root), '.youcoded', 'comments', 'notes.md.json'));
    expect(await resolveWatchTarget({ path: '../../etc/passwd.docx', projectRoot: root })).toEqual({ ok: false, error: 'path-outside-project' });
    // A real, readable file that is not a saved folder, indexed project or tracked file is refused with no project folder.
    await fs.promises.writeFile(path.join(root, 'budget.xlsx'), 'x');
    expect(await resolveWatchTarget({ path: path.join(root, 'budget.xlsx') })).toEqual({ ok: false, error: 'path-not-tracked' });
  });
});

describe('a chat that deployed the comments tool', () => {
  it('has its deploy folder deleted once the chat exits; an exit with no deploy, or both events together, never throws', async () => {
    const manager = new EventEmitter();
    wireDocCommentsSessionLifecycle(manager as any);
    const deployDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-doc-comments-deploy-cleanup-'));
    fs.writeFileSync(path.join(deployDir, 'mcp-config.json'), '{"mcpServers":{}}');
    manager.emit('doc-comments-mcp-attached', 'sess-cleanup', '/some/project', 'tok-123', 'youcoded-doc-comments-deadbeef', deployDir);
    expect(fs.existsSync(deployDir)).toBe(true); // not yet: the chat has not exited
    manager.emit('session-exit', 'sess-cleanup', 0);
    await vi.waitFor(() => expect(fs.existsSync(deployDir)).toBe(false)); // the cleanup is fire-and-forget
    expect(() => manager.emit('session-exit', 'never-attached', 0)).not.toThrow();
  });
});
