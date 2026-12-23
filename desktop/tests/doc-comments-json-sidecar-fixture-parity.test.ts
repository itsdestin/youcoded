// Desktop/Android parity for the plain-text JSON sidecar. Node and JVM never share a test run, so both read
// the same checked-in fixture: desktop/tests/fixtures/doc-comments/json-sidecar/thread.json is copied VERBATIM
// to app/src/test/resources/doc-comments/json-sidecar/thread.json (DocCommentsStoreTest.kt).
// Proves desktop reads Android's shape and keeps it after its own mutation.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { listComments, replyToComment, editComment, editReply, deleteComment, deleteReply } from '../src/main/doc-comments/doc-comments-store';
import type { CommentsSidecarFile } from '../src/shared/doc-comments-types';

const FIXTURE_PATH = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  'fixtures',
  'doc-comments',
  'json-sidecar',
  'thread.json'
);

let root: string;

beforeEach(async () => {
  root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-doc-comments-json-parity-'));
});
afterEach(async () => {
  await fs.promises.rm(root, { recursive: true, force: true });
});

describe('shared JSON sidecar fixture — desktop reads the same shape Android writes', () => {
  it('desktop\'s real listComments() parses the checked-in fixture unchanged', async () => {
    const sidecarPath = path.join(root, '.youcoded', 'comments', 'docs', 'plan.md.json');
    await fs.promises.mkdir(path.dirname(sidecarPath), { recursive: true });
    await fs.promises.copyFile(FIXTURE_PATH, sidecarPath);

    const result = await listComments({ path: 'docs/plan.md', projectRoot: root });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.comments).toHaveLength(1);
    const comment = result.comments[0];
    expect(comment).toMatchObject({
      id: 'c-fixture-0001',
      path: 'docs/plan.md',
      text: 'Can we cut this?',
      author: 'person:Priya Shah',
      resolved: true,
    });
    expect(comment.selector).toEqual({
      kind: 'text',
      selector: {
        type: 'TextQuoteSelector',
        exact: 'cut the onboarding step',
        prefix: 'we should probably ',
        suffix: ' before shipping',
        occurrence: 0,
      },
    });
    expect(comment.replies).toEqual([
      { id: 'c-fixture-0001-r1', author: 'user', text: 'Agreed, cutting it.', createdAt: 1758000100000 },
    ]);
    expect(comment.history).toEqual([{ by: 'user', at: 1758000200000, action: 'resolved' }]);
  });

  it('a reply desktop appends keeps the exact field shape Android\'s own reader/writer expects', async () => {
    const sidecarPath = path.join(root, '.youcoded', 'comments', 'docs', 'plan.md.json');
    await fs.promises.mkdir(path.dirname(sidecarPath), { recursive: true });
    await fs.promises.copyFile(FIXTURE_PATH, sidecarPath);

    const replied = await replyToComment({
      path: 'docs/plan.md',
      projectRoot: root,
      id: 'c-fixture-0001',
      text: 'from desktop',
      author: 'assistant',
    });
    // `reply` returns the persisted `CommentReply`.
    expect(replied).toEqual({
      ok: true,
      reply: { id: 'c-fixture-0001-r2', author: 'assistant', text: 'from desktop', createdAt: expect.any(Number) },
    });

    const onDisk: CommentsSidecarFile = JSON.parse(await fs.promises.readFile(sidecarPath, 'utf8'));
    expect(onDisk.version).toBe(1);
    const comment = onDisk.comments[0];
    // Every field and type Android's PersistedComment.fromJson requires (DocCommentTypes.kt).
    expect(typeof comment.id).toBe('string');
    expect(typeof comment.path).toBe('string');
    expect(typeof comment.text).toBe('string');
    expect(typeof comment.author).toBe('string');
    expect(typeof comment.createdAt).toBe('number');
    expect(typeof comment.resolved).toBe('boolean');
    expect(Array.isArray(comment.replies)).toBe(true);
    expect(Array.isArray(comment.history)).toBe(true);
    expect(comment.replies).toHaveLength(2);
    const newReply = comment.replies[1];
    expect(newReply.author).toBe('assistant');
    expect(newReply.text).toBe('from desktop');
    expect(typeof newReply.createdAt).toBe('number');
    expect(newReply.id).toBe('c-fixture-0001-r2');
  });

  // Both platforms keep unknown fields (Android: `overlayJson`), so a sidecar either writes stays readable and
  // mutable by the other.
  it("desktop reads an Android-written result that carries unknown fields, and its own mutation keeps them", async () => {
    const sidecarPath = path.join(root, '.youcoded', 'comments', 'docs', 'plan.md.json');
    await fs.promises.mkdir(path.dirname(sidecarPath), { recursive: true });
    // What Android's writer would produce: every known field, plus unknown ones at the top level, on the
    // comment and on a reply.
    const androidWritten = {
      version: 1,
      syncedFromDevice: 'pixel-9a',
      comments: [
        {
          id: 'c-fixture-0001',
          path: 'docs/plan.md',
          selector: {
            kind: 'text',
            selector: {
              type: 'TextQuoteSelector',
              exact: 'cut the onboarding step',
              prefix: 'we should probably ',
              suffix: ' before shipping',
              occurrence: 0,
            },
          },
          text: 'Can we cut this?',
          author: 'person:Priya Shah',
          createdAt: 1758000000000,
          priority: 'high',
          replies: [
            { id: 'c-fixture-0001-r1', author: 'user', text: 'Agreed, cutting it.', createdAt: 1758000100000, reactedWith: '👍' },
            { id: 'c-fixture-0001-r2', author: 'assistant', text: 'from android', createdAt: 1758000300000 },
          ],
          resolved: true,
          history: [{ by: 'user', at: 1758000200000, action: 'resolved' }],
        },
      ],
    };
    await fs.promises.writeFile(sidecarPath, JSON.stringify(androidWritten));

    const listed = await listComments({ path: 'docs/plan.md', projectRoot: root });
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.comments).toHaveLength(1);
    expect(listed.comments[0]).toMatchObject({ id: 'c-fixture-0001', resolved: true });

    const replied = await replyToComment({
      path: 'docs/plan.md',
      projectRoot: root,
      id: 'c-fixture-0001',
      text: 'from desktop too',
      author: 'assistant',
    });
    // `reply` returns the persisted `CommentReply`.
    expect(replied).toEqual({
      ok: true,
      reply: { id: 'c-fixture-0001-r3', author: 'assistant', text: 'from desktop too', createdAt: expect.any(Number) },
    });

    const onDisk = JSON.parse(await fs.promises.readFile(sidecarPath, 'utf8'));
    // Desktop's own mutation preserved every unknown field Android wrote,
    // even the ones on parts of the record this mutation never touched.
    expect(onDisk.syncedFromDevice).toBe('pixel-9a');
    const comment = onDisk.comments[0];
    expect(comment.priority).toBe('high');
    expect(comment.replies).toHaveLength(3);
    expect(comment.replies[0].reactedWith).toBe('👍');
    expect(comment.replies[2].text).toBe('from desktop too');
  });

  // The same parity for edit.
  it("desktop's real editComment() keeps the exact field shape Android's own reader/writer expects", async () => {
    const sidecarPath = path.join(root, '.youcoded', 'comments', 'docs', 'plan.md.json');
    await fs.promises.mkdir(path.dirname(sidecarPath), { recursive: true });
    await fs.promises.copyFile(FIXTURE_PATH, sidecarPath);

    const edited = await editComment({ path: 'docs/plan.md', projectRoot: root, id: 'c-fixture-0001', text: 'Edited from desktop.' });
    expect(edited).toEqual({ ok: true });

    const onDisk: CommentsSidecarFile = JSON.parse(await fs.promises.readFile(sidecarPath, 'utf8'));
    const comment = onDisk.comments[0];
    expect(comment.text).toBe('Edited from desktop.');
    // No "edited" marker is ever stored (design doc §"Edit and delete") —
    // every other field, including the reply Android's own writer would
    // expect unchanged, stays exactly as the fixture had it.
    expect(comment.id).toBe('c-fixture-0001');
    expect(comment.author).toBe('person:Priya Shah');
    expect(comment.resolved).toBe(true);
    expect(comment.replies).toHaveLength(1);
    expect(comment.replies[0]).toEqual({ id: 'c-fixture-0001-r1', author: 'user', text: 'Agreed, cutting it.', createdAt: 1758000100000 });
  });

  it("desktop's real editReply() keeps the exact field shape Android's own reader/writer expects", async () => {
    const sidecarPath = path.join(root, '.youcoded', 'comments', 'docs', 'plan.md.json');
    await fs.promises.mkdir(path.dirname(sidecarPath), { recursive: true });
    await fs.promises.copyFile(FIXTURE_PATH, sidecarPath);

    const edited = await editReply({ path: 'docs/plan.md', projectRoot: root, id: 'c-fixture-0001', replyId: 'c-fixture-0001-r1', text: 'Edited reply from desktop.' });
    expect(edited).toEqual({
      ok: true,
      reply: { id: 'c-fixture-0001-r1', author: 'user', text: 'Edited reply from desktop.', createdAt: 1758000100000 },
    });

    const onDisk: CommentsSidecarFile = JSON.parse(await fs.promises.readFile(sidecarPath, 'utf8'));
    const comment = onDisk.comments[0];
    expect(comment.text).toBe('Can we cut this?'); // root untouched
    expect(comment.replies).toHaveLength(1);
    expect(comment.replies[0]).toEqual({ id: 'c-fixture-0001-r1', author: 'user', text: 'Edited reply from desktop.', createdAt: 1758000100000 });
  });

  it("desktop's real deleteReply() removes just the one reply, leaving the root comment's own field shape untouched", async () => {
    const sidecarPath = path.join(root, '.youcoded', 'comments', 'docs', 'plan.md.json');
    await fs.promises.mkdir(path.dirname(sidecarPath), { recursive: true });
    await fs.promises.copyFile(FIXTURE_PATH, sidecarPath);

    const deleted = await deleteReply({ path: 'docs/plan.md', projectRoot: root, id: 'c-fixture-0001', replyId: 'c-fixture-0001-r1' });
    expect(deleted).toEqual({ ok: true });

    const onDisk: CommentsSidecarFile = JSON.parse(await fs.promises.readFile(sidecarPath, 'utf8'));
    expect(onDisk.comments).toHaveLength(1);
    const comment = onDisk.comments[0];
    expect(comment.id).toBe('c-fixture-0001');
    expect(comment.text).toBe('Can we cut this?');
    expect(comment.resolved).toBe(true);
    expect(comment.replies).toEqual([]);
  });

  it("desktop's real deleteComment() removes the WHOLE thread — root and reply both gone (decisions.json: \"deleting a thread's first comment deletes the whole thread\")", async () => {
    const sidecarPath = path.join(root, '.youcoded', 'comments', 'docs', 'plan.md.json');
    await fs.promises.mkdir(path.dirname(sidecarPath), { recursive: true });
    await fs.promises.copyFile(FIXTURE_PATH, sidecarPath);

    const deleted = await deleteComment({ path: 'docs/plan.md', projectRoot: root, id: 'c-fixture-0001' });
    expect(deleted).toEqual({ ok: true });

    const onDisk: CommentsSidecarFile = JSON.parse(await fs.promises.readFile(sidecarPath, 'utf8'));
    expect(onDisk.version).toBe(1);
    expect(onDisk.comments).toEqual([]);

    const listed = await listComments({ path: 'docs/plan.md', projectRoot: root });
    expect(listed).toEqual({ ok: true, comments: [] });
  });
});
