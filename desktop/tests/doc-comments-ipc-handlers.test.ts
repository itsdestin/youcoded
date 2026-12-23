// IPC plumbing (design §1.6): every docComments channel reaches the store's containment check with `path`, so
// traversal and symlink escapes are refused at the IPC surface too. Also the unfiltered docComments:changed
// broadcast and watch/unwatch.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { wireDocCommentsPush } from '../src/main/doc-comments/ipc-handlers';
import { registerDesktopChannels } from '../src/main/ipc/channel-table';
import { IPC } from '../src/shared/backend-contract';
import { addComment } from '../src/main/doc-comments/doc-comments-store';
import { __resetDocCommentsWatcherForTest } from '../src/main/doc-comments/doc-comments-watcher';
import type { CellSelector, CommentSelector } from '../src/shared/doc-comments-types';

const CELL_SELECTOR: CommentSelector = { kind: 'cell', selector: { type: 'CellSelector', cell: 'A1' } as CellSelector };
const FIXTURES_DIR = path.join(__dirname, 'fixtures', 'doc-comments');

/** A minimal ipcMain fake that captures each handler by channel name, the
 *  same shape ipc-handlers.test.ts's own mockIpcMain uses. */
function fakeIpcMain() {
  const handlers = new Map<string, (e: any, payload: any) => Promise<any>>();
  return {
    handle: (channel: string, fn: any) => { handlers.set(channel, fn); },
    call: (channel: string, payload: any, e: any = fakeEvent()) => handlers.get(channel)!(e, payload),
  };
}

/** The docComments:* channels are channel-table entries: registers them (the fake records them) with the change
 *  push and the live-session folders the project-root gate counts as known. */
function registerDocCommentsHandlers(ipcMain: ReturnType<typeof fakeIpcMain>, deps: { getAllWebContents: () => any[]; sessionRoots: () => string[] }): void {
  wireDocCommentsPush(deps);
  const docOnly = { handle: (channel: string, fn: any) => { if (channel.startsWith('docComments:')) ipcMain.handle(channel, fn); }, on: () => {} };
  registerDesktopChannels(docOnly, () => null, () => {}, () => ({ sessionManager: {} as any, sendToWindows: () => {}, sendToPhones: () => {}, sessionRoots: deps.sessionRoots }));
}

function fakeEvent(senderId = 1) {
  const listeners = new Map<string, () => void>();
  return {
    sender: {
      id: senderId,
      once: (evt: string, cb: () => void) => listeners.set(evt, cb),
    },
    __fireDestroyed: () => listeners.get('destroyed')?.(),
  };
}

describe('registerDocCommentsHandlers', () => {
  let root: string;
  let deps: { getAllWebContents: () => any[]; sent: any[]; sessionRoots: () => string[] };

  beforeEach(async () => {
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-doc-comments-ipc-'));
    const sent: any[] = [];
    deps = {
      sent,
      getAllWebContents: () => [{ isDestroyed: () => false, send: (channel: string, payload: any) => sent.push({ channel, payload }) }],
      // `root` is a bare mkdtemp() dir, so it must count as "known" through the live-session-cwd carve-out.
      sessionRoots: () => [root],
    };
  });
  afterEach(async () => {
    __resetDocCommentsWatcherForTest();
    await fs.promises.rm(root, { recursive: true, force: true });
  });

  it('list/add succeed for an ordinary in-project path', async () => {
    const ipcMain = fakeIpcMain();
    registerDocCommentsHandlers(ipcMain as any, deps);
    const added = await ipcMain.call(IPC.DOC_COMMENTS_ADD, {
      path: 'docs/plan.md', projectRoot: root, selector: CELL_SELECTOR, text: 'hello', author: 'user',
    });
    expect(added).toEqual({ ok: true, id: expect.any(String) });
    const listed = await ipcMain.call(IPC.DOC_COMMENTS_LIST, { path: 'docs/plan.md', projectRoot: root });
    expect(listed.ok).toBe(true);
    expect(listed.comments).toHaveLength(1);
  });

  // Android refuses a missing or malformed `selector` on add; desktop must refuse the same shapes, or it
  // persists a comment with no selector.
  describe('a missing or malformed selector is refused (Android parity)', () => {
    it('refuses when selector is entirely absent', async () => {
      const ipcMain = fakeIpcMain();
      registerDocCommentsHandlers(ipcMain as any, deps);
      const result = await ipcMain.call(IPC.DOC_COMMENTS_ADD, {
        path: 'docs/plan.md', projectRoot: root, text: 'hello', author: 'user',
      });
      expect(result).toEqual({ ok: false, error: 'missing-field', field: 'selector' });
      const listed = await ipcMain.call(IPC.DOC_COMMENTS_LIST, { path: 'docs/plan.md', projectRoot: root });
      expect(listed.comments ?? []).toHaveLength(0);
    });

    it('refuses when selector has no recognized `kind`', async () => {
      const ipcMain = fakeIpcMain();
      registerDocCommentsHandlers(ipcMain as any, deps);
      const result = await ipcMain.call(IPC.DOC_COMMENTS_ADD, {
        path: 'docs/plan.md', projectRoot: root, selector: { kind: 'bogus', selector: {} }, text: 'hello', author: 'user',
      });
      expect(result).toEqual({ ok: false, error: 'missing-field', field: 'selector' });
    });

    it('refuses when selector.selector (the inner object) is missing', async () => {
      const ipcMain = fakeIpcMain();
      registerDocCommentsHandlers(ipcMain as any, deps);
      const result = await ipcMain.call(IPC.DOC_COMMENTS_ADD, {
        path: 'docs/plan.md', projectRoot: root, selector: { kind: 'cell' }, text: 'hello', author: 'user',
      });
      expect(result).toEqual({ ok: false, error: 'missing-field', field: 'selector' });
    });

    it('still accepts a selector missing only INNER fields — Android defaults those, never refuses', async () => {
      const ipcMain = fakeIpcMain();
      registerDocCommentsHandlers(ipcMain as any, deps);
      // No `exact`/`prefix`/`suffix`/`occurrence` — Android's
      // TextQuoteSelector.fromJson defaults every one of these rather than
      // refusing, so desktop must not be STRICTER than Android here.
      const result = await ipcMain.call(IPC.DOC_COMMENTS_ADD, {
        path: 'docs/plan.md', projectRoot: root, selector: { kind: 'text', selector: {} }, text: 'hello', author: 'user',
      });
      expect(result.ok).toBe(true);
    });
  });

  // The renderer mints the comment id; the handler forwards it.
  it('forwards a caller-supplied id straight through to the store (F4, T5 review)', async () => {
    const ipcMain = fakeIpcMain();
    registerDocCommentsHandlers(ipcMain as any, deps);
    const callerId = 'c-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const added = await ipcMain.call(IPC.DOC_COMMENTS_ADD, {
      path: 'docs/plan.md', projectRoot: root, selector: CELL_SELECTOR, text: 'hello', author: 'user', id: callerId,
    });
    expect(added).toEqual({ ok: true, id: callerId });
    const listed = await ipcMain.call(IPC.DOC_COMMENTS_LIST, { path: 'docs/plan.md', projectRoot: root });
    expect(listed.comments[0].id).toBe(callerId);
  });

  // .xlsx mutations are real. q3.xlsx has two sheets, so a write selector must name `sheet`. Legacy Notes are
  // never surfaced, so a THREAD is added first.
  it('list on a .xlsx target reads the file’s own comments; add/reply/resolve/reopen/move all write for real', async () => {
    await fs.promises.mkdir(path.join(root, 'reports'), { recursive: true });
    await fs.promises.copyFile(path.join(FIXTURES_DIR, 'q3-sales-by-rep.xlsx'), path.join(root, 'reports', 'q3.xlsx'));
    const ipcMain = fakeIpcMain();
    registerDocCommentsHandlers(ipcMain as any, deps);
    const listedBefore = await ipcMain.call(IPC.DOC_COMMENTS_LIST, { path: 'reports/q3.xlsx', projectRoot: root });
    expect(listedBefore.ok).toBe(true);
    expect(listedBefore.comments).toEqual([]);

    const cellSelector: CommentSelector = { kind: 'cell', selector: { type: 'CellSelector', cell: 'A1', sheet: 'Q3' } as CellSelector };
    const added = await ipcMain.call(IPC.DOC_COMMENTS_ADD, {
      path: 'reports/q3.xlsx', projectRoot: root, selector: cellSelector, text: 'x', author: 'user',
    });
    expect(added).toEqual({ ok: true, id: expect.stringMatching(/^xt-/), text: 'x' });

    const listed = await ipcMain.call(IPC.DOC_COMMENTS_LIST, { path: 'reports/q3.xlsx', projectRoot: root });
    expect(listed.comments.length).toBeGreaterThan(0);
    const id = added.id;

    // Review leftover (a): reply is now enriched with the persisted
    // CommentReply, mirroring docx's own already-enriched reply response.
    const replied = await ipcMain.call(IPC.DOC_COMMENTS_REPLY, {
      path: 'reports/q3.xlsx', projectRoot: root, id, text: 'thanks', author: 'user',
    });
    expect(replied).toEqual({ ok: true, reply: { id: expect.stringMatching(/^xt-.*-r1$/), author: 'user', text: 'thanks', createdAt: expect.any(Number) } });

    const resolved = await ipcMain.call(IPC.DOC_COMMENTS_RESOLVE, {
      path: 'reports/q3.xlsx', projectRoot: root, id, by: 'user',
    });
    expect(resolved).toEqual({ ok: true });

    const reopened = await ipcMain.call(IPC.DOC_COMMENTS_REOPEN, {
      path: 'reports/q3.xlsx', projectRoot: root, id, by: 'user',
    });
    expect(reopened).toEqual({ ok: true });

    // Review F3 (Medium) partial fix: move now returns the FRESH,
    // hint-accurate id (embedding the new cell) rather than a bare {ok:true}.
    const moved = await ipcMain.call(IPC.DOC_COMMENTS_MOVE, {
      path: 'reports/q3.xlsx', projectRoot: root, id,
      newSelector: { kind: 'cell', selector: { type: 'CellSelector', cell: 'C2', sheet: 'Q3' } },
    });
    expect(moved).toEqual({ ok: true, id: expect.stringMatching(/^xt-\d+-C2-/) });

    // An id this file doesn't have refuses honestly rather than guessing.
    const missing = await ipcMain.call(IPC.DOC_COMMENTS_REPLY, {
      path: 'reports/q3.xlsx', projectRoot: root, id: 'x-999-Z99', text: 'x', author: 'user',
    });
    expect(missing).toEqual({ ok: false, error: 'comment-not-found' });
  });

  it('list on a .docx target reads the file’s own comments; add/reply/resolve/reopen/move all write for real', async () => {
    await fs.promises.mkdir(path.join(root, 'docs'), { recursive: true });
    await fs.promises.copyFile(path.join(FIXTURES_DIR, 'launch-brief.docx'), path.join(root, 'docs', 'launch-brief.docx'));
    const ipcMain = fakeIpcMain();
    registerDocCommentsHandlers(ipcMain as any, deps);
    const listed = await ipcMain.call(IPC.DOC_COMMENTS_LIST, { path: 'docs/launch-brief.docx', projectRoot: root });
    expect(listed.ok).toBe(true);
    expect(listed.comments.length).toBeGreaterThan(0);

    const textSelector: CommentSelector = {
      kind: 'text',
      selector: { type: 'TextQuoteSelector', exact: 'Marketing emails go out', prefix: '', suffix: '', occurrence: 0 },
    };
    const added = await ipcMain.call(IPC.DOC_COMMENTS_ADD, {
      path: 'docs/launch-brief.docx', projectRoot: root, selector: textSelector, text: 'x', author: 'user',
    });
    expect(added).toEqual({ ok: true, id: expect.stringMatching(/^w-/), text: 'x' });

    const replied = await ipcMain.call(IPC.DOC_COMMENTS_REPLY, {
      path: 'docs/launch-brief.docx', projectRoot: root, id: 'w-1', text: 'thanks', author: 'user',
    });
    // A docx reply's id depends on the file's state at write time, so only its shape is asserted.
    expect(replied).toEqual({ ok: true, reply: expect.objectContaining({ text: 'thanks', author: 'user' }) });
    expect((replied as any).reply.id).toMatch(/^w-1-r\d+$/);

    const resolved = await ipcMain.call(IPC.DOC_COMMENTS_RESOLVE, {
      path: 'docs/launch-brief.docx', projectRoot: root, id: 'w-1', by: 'user',
    });
    expect(resolved).toEqual({ ok: true });

    const reopened = await ipcMain.call(IPC.DOC_COMMENTS_REOPEN, {
      path: 'docs/launch-brief.docx', projectRoot: root, id: 'w-1', by: 'user',
    });
    expect(reopened).toEqual({ ok: true });

    const moved = await ipcMain.call(IPC.DOC_COMMENTS_MOVE, {
      path: 'docs/launch-brief.docx', projectRoot: root, id: 'w-1', newSelector: textSelector,
    });
    expect(moved).toEqual({ ok: true });

    // A cell selector reaching a Word target is a caller bug, not a
    // format-not-yet-built refusal — refused honestly, not silently coerced.
    const badAdd = await ipcMain.call(IPC.DOC_COMMENTS_ADD, {
      path: 'docs/launch-brief.docx', projectRoot: root, selector: CELL_SELECTOR, text: 'x', author: 'user',
    });
    expect(badAdd).toEqual({ ok: false, error: 'invalid-selector' });

    // An id this file doesn't have refuses honestly rather than guessing.
    const missing = await ipcMain.call(IPC.DOC_COMMENTS_REPLY, {
      path: 'docs/launch-brief.docx', projectRoot: root, id: 'w-999', text: 'x', author: 'user',
    });
    expect(missing).toEqual({ ok: false, error: 'comment-not-found' });
  });

  // Format is decided from the realpath (`resolveNativeFormat`), or a `.txt` symlink to a `.docx` would write
  // into the inert sidecar. Project-relative is the common shape for a caller.
  it('a .txt symlink pointing at a real .docx is dispatched as the Word document it actually is, not the sidecar', async () => {
    await fs.promises.mkdir(path.join(root, 'docs'), { recursive: true });
    const realDocx = path.join(root, 'docs', 'launch-brief.docx');
    await fs.promises.copyFile(path.join(FIXTURES_DIR, 'launch-brief.docx'), realDocx);
    const link = path.join(root, 'docs', 'notes.txt');
    try {
      await fs.promises.symlink(realDocx, link);
    } catch {
      return; // no symlink rights on this platform — skip, same precedent as doc-comments-store.test.ts
    }
    const ipcMain = fakeIpcMain();
    registerDocCommentsHandlers(ipcMain as any, deps);
    const textSelector: CommentSelector = {
      kind: 'text',
      selector: { type: 'TextQuoteSelector', exact: 'Marketing emails go out', prefix: '', suffix: '', occurrence: 0 },
    };
    const added = await ipcMain.call(IPC.DOC_COMMENTS_ADD, {
      path: 'docs/notes.txt', projectRoot: root, selector: textSelector, text: 'via disguised symlink', author: 'user',
    });
    // A docx-shaped id (w-N) proves this dispatched to the NATIVE writer, not
    // the sidecar store (which would have minted a c-<uuid> instead).
    expect(added).toEqual({ ok: true, id: expect.stringMatching(/^w-/), text: 'via disguised symlink' });

    // The comment actually landed in the REAL document...
    const listedViaRealName = await ipcMain.call(IPC.DOC_COMMENTS_LIST, { path: 'docs/launch-brief.docx', projectRoot: root });
    expect(listedViaRealName.ok).toBe(true);
    expect(listedViaRealName.comments.some((c: any) => c.text === 'via disguised symlink')).toBe(true);

    // ...and no inert JSON sidecar was ever created for the disguised name —
    // the exact silent mis-routing this finding warned about.
    const sidecarPath = path.join(root, '.youcoded', 'comments', 'docs', 'notes.txt.json');
    await expect(fs.promises.access(sidecarPath)).rejects.toThrow();
  });

  it('refuses a ../../etc/passwd-shaped path on EVERY one of the ten channels', async () => {
    const ipcMain = fakeIpcMain();
    registerDocCommentsHandlers(ipcMain as any, deps);
    const evil = '../../../../../../etc/passwd';
    const calls: Array<[string, any]> = [
      [IPC.DOC_COMMENTS_LIST, { path: evil, projectRoot: root }],
      [IPC.DOC_COMMENTS_ADD, { path: evil, projectRoot: root, selector: CELL_SELECTOR, text: 'x', author: 'user' }],
      [IPC.DOC_COMMENTS_REPLY, { path: evil, projectRoot: root, id: 'c-x', text: 'x', author: 'user' }],
      [IPC.DOC_COMMENTS_RESOLVE, { path: evil, projectRoot: root, id: 'c-x', by: 'user' }],
      [IPC.DOC_COMMENTS_REOPEN, { path: evil, projectRoot: root, id: 'c-x', by: 'user' }],
      [IPC.DOC_COMMENTS_MOVE, { path: evil, projectRoot: root, id: 'c-x', newSelector: CELL_SELECTOR }],
      // Edit/delete get the same containment check.
      [IPC.DOC_COMMENTS_EDIT, { path: evil, projectRoot: root, id: 'c-x', text: 'x' }],
      [IPC.DOC_COMMENTS_EDIT_REPLY, { path: evil, projectRoot: root, id: 'c-x', replyId: 'c-x-r1', text: 'x' }],
      [IPC.DOC_COMMENTS_DELETE, { path: evil, projectRoot: root, id: 'c-x' }],
      [IPC.DOC_COMMENTS_DELETE_REPLY, { path: evil, projectRoot: root, id: 'c-x', replyId: 'c-x-r1' }],
    ];
    for (const [channel, payload] of calls) {
      const result = await ipcMain.call(channel, payload);
      expect(result, `${channel} did not refuse ${evil}`).toEqual({ ok: false, error: 'path-outside-project' });
    }
  });

  it('refuses a symlink-outside-the-project path on all eight id-based mutations (review 3, F1)', async () => {
    const secret = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-doc-comments-secret-'));
    const secretFile = path.join(secret, 'x.md');
    await fs.promises.writeFile(secretFile, 'do not comment on me');
    const link = path.join(root, 'escape.md');
    try {
      await fs.promises.symlink(secretFile, link);
    } catch {
      return; // no symlink rights on this platform — skip, same precedent as doc-comments-store.test.ts
    }
    try {
      const ipcMain = fakeIpcMain();
      registerDocCommentsHandlers(ipcMain as any, deps);
      const calls: Array<[string, any]> = [
        [IPC.DOC_COMMENTS_REPLY, { path: 'escape.md', projectRoot: root, id: 'c-x', text: 'x', author: 'user' }],
        [IPC.DOC_COMMENTS_RESOLVE, { path: 'escape.md', projectRoot: root, id: 'c-x', by: 'user' }],
        [IPC.DOC_COMMENTS_REOPEN, { path: 'escape.md', projectRoot: root, id: 'c-x', by: 'user' }],
        [IPC.DOC_COMMENTS_MOVE, { path: 'escape.md', projectRoot: root, id: 'c-x', newSelector: CELL_SELECTOR }],
        [IPC.DOC_COMMENTS_EDIT, { path: 'escape.md', projectRoot: root, id: 'c-x', text: 'x' }],
        [IPC.DOC_COMMENTS_EDIT_REPLY, { path: 'escape.md', projectRoot: root, id: 'c-x', replyId: 'c-x-r1', text: 'x' }],
        [IPC.DOC_COMMENTS_DELETE, { path: 'escape.md', projectRoot: root, id: 'c-x' }],
        [IPC.DOC_COMMENTS_DELETE_REPLY, { path: 'escape.md', projectRoot: root, id: 'c-x', replyId: 'c-x-r1' }],
      ];
      for (const [channel, payload] of calls) {
        const result = await ipcMain.call(channel, payload);
        expect(result, `${channel} did not refuse the symlink escape`).toEqual({ ok: false, error: 'path-outside-project' });
      }
    } finally {
      await fs.promises.rm(secret, { recursive: true, force: true });
    }
  });

  it('reply/resolve/reopen/move succeed against a comment never list()-ed in THIS process (review 3, F1)', async () => {
    // A fresh call to the real store (not through this test's ipcMain) —
    // mirrors doc-comments-store.test.ts's own "no warm list() cache" case,
    // exercised here at the IPC surface instead of the store's bare API.
    const added = await addComment({ path: 'docs/cold.md', projectRoot: root, selector: CELL_SELECTOR, text: 'seed', author: 'user' });
    expect(added.ok).toBe(true);
    if (!added.ok) return;
    const ipcMain = fakeIpcMain();
    registerDocCommentsHandlers(ipcMain as any, deps);
    const args = { path: 'docs/cold.md', projectRoot: root, id: added.id };
    // The sidecar `reply` returns the persisted reply too.
    await expect(ipcMain.call(IPC.DOC_COMMENTS_REPLY, { ...args, text: 'hi', author: 'assistant' })).resolves.toEqual({
      ok: true, reply: expect.objectContaining({ text: 'hi', author: 'assistant' }),
    });
    await expect(ipcMain.call(IPC.DOC_COMMENTS_RESOLVE, { ...args, by: 'assistant' })).resolves.toEqual({ ok: true });
    await expect(ipcMain.call(IPC.DOC_COMMENTS_REOPEN, { ...args, by: 'user' })).resolves.toEqual({ ok: true });
    await expect(ipcMain.call(IPC.DOC_COMMENTS_MOVE, { ...args, newSelector: CELL_SELECTOR })).resolves.toEqual({ ok: true });
    // Same cold-process guarantee for edit/delete.
    await expect(ipcMain.call(IPC.DOC_COMMENTS_EDIT, { ...args, text: 'edited cold' })).resolves.toEqual({ ok: true });
    const relisted = await ipcMain.call(IPC.DOC_COMMENTS_LIST, { path: 'docs/cold.md', projectRoot: root });
    const replyId = relisted.comments[0].replies[0].id;
    await expect(ipcMain.call(IPC.DOC_COMMENTS_EDIT_REPLY, { path: 'docs/cold.md', projectRoot: root, id: added.id, replyId, text: 'edited reply cold' }))
      .resolves.toEqual({ ok: true, reply: expect.objectContaining({ text: 'edited reply cold' }) });
    await expect(ipcMain.call(IPC.DOC_COMMENTS_DELETE_REPLY, { path: 'docs/cold.md', projectRoot: root, id: added.id, replyId })).resolves.toEqual({ ok: true });
    await expect(ipcMain.call(IPC.DOC_COMMENTS_DELETE, { path: 'docs/cold.md', projectRoot: root, id: added.id })).resolves.toEqual({ ok: true });
  });

  // Same format dispatch for the edit/delete channels on all three target shapes.
  describe('docComments:edit / :edit-reply / :delete / :delete-reply — format dispatch', () => {
    it('a plain markdown target round-trips edit/edit-reply/delete-reply/delete through the sidecar', async () => {
      const ipcMain = fakeIpcMain();
      registerDocCommentsHandlers(ipcMain as any, deps);
      const added = await ipcMain.call(IPC.DOC_COMMENTS_ADD, {
        path: 'docs/plan.md', projectRoot: root, selector: CELL_SELECTOR, text: 'original', author: 'user',
      });
      expect(added.ok).toBe(true);
      const replied = await ipcMain.call(IPC.DOC_COMMENTS_REPLY, { path: 'docs/plan.md', projectRoot: root, id: added.id, text: 'a reply', author: 'user' });
      const replyId = replied.reply.id;

      await expect(ipcMain.call(IPC.DOC_COMMENTS_EDIT, { path: 'docs/plan.md', projectRoot: root, id: added.id, text: 'rewritten' }))
        .resolves.toEqual({ ok: true });
      await expect(ipcMain.call(IPC.DOC_COMMENTS_EDIT_REPLY, { path: 'docs/plan.md', projectRoot: root, id: added.id, replyId, text: 'reply rewritten' }))
        .resolves.toEqual({ ok: true, reply: expect.objectContaining({ text: 'reply rewritten' }) });
      const afterEdit = await ipcMain.call(IPC.DOC_COMMENTS_LIST, { path: 'docs/plan.md', projectRoot: root });
      expect(afterEdit.comments[0]).toMatchObject({ text: 'rewritten' });
      expect(afterEdit.comments[0].replies[0]).toMatchObject({ text: 'reply rewritten' });

      await expect(ipcMain.call(IPC.DOC_COMMENTS_DELETE_REPLY, { path: 'docs/plan.md', projectRoot: root, id: added.id, replyId })).resolves.toEqual({ ok: true });
      await expect(ipcMain.call(IPC.DOC_COMMENTS_DELETE, { path: 'docs/plan.md', projectRoot: root, id: added.id })).resolves.toEqual({ ok: true });
      const afterDelete = await ipcMain.call(IPC.DOC_COMMENTS_LIST, { path: 'docs/plan.md', projectRoot: root });
      expect(afterDelete.comments).toEqual([]);
    });

    it('a .docx target dispatches edit/delete to the real Word writer, not the sidecar', async () => {
      await fs.promises.mkdir(path.join(root, 'docs'), { recursive: true });
      await fs.promises.copyFile(path.join(FIXTURES_DIR, 'launch-brief.docx'), path.join(root, 'docs', 'launch-brief.docx'));
      const ipcMain = fakeIpcMain();
      registerDocCommentsHandlers(ipcMain as any, deps);

      const edited = await ipcMain.call(IPC.DOC_COMMENTS_EDIT, { path: 'docs/launch-brief.docx', projectRoot: root, id: 'w-1', text: 'edited via IPC' });
      expect(edited).toEqual({ ok: true, text: 'edited via IPC' });
      const listed = await ipcMain.call(IPC.DOC_COMMENTS_LIST, { path: 'docs/launch-brief.docx', projectRoot: root });
      expect(listed.comments.find((c: any) => c.id === 'w-1')?.text).toBe('edited via IPC');
      const replyId = listed.comments.find((c: any) => c.id === 'w-1')?.replies[0]?.id;

      await expect(ipcMain.call(IPC.DOC_COMMENTS_EDIT_REPLY, { path: 'docs/launch-brief.docx', projectRoot: root, id: 'w-1', replyId, text: 'reply via IPC' }))
        .resolves.toEqual({ ok: true, reply: expect.objectContaining({ text: 'reply via IPC' }) });
      await expect(ipcMain.call(IPC.DOC_COMMENTS_DELETE, { path: 'docs/launch-brief.docx', projectRoot: root, id: 'w-1' })).resolves.toEqual({ ok: true });
      const afterDelete = await ipcMain.call(IPC.DOC_COMMENTS_LIST, { path: 'docs/launch-brief.docx', projectRoot: root });
      expect(afterDelete.comments.some((c: any) => c.id === 'w-1')).toBe(false);

      // No inert JSON sidecar was ever created for this native-format target.
      const sidecarPath = path.join(root, '.youcoded', 'comments', 'docs', 'launch-brief.docx.json');
      await expect(fs.promises.access(sidecarPath)).rejects.toThrow();
    });

    it('a .xlsx target dispatches edit/delete to the real Excel writer, not the sidecar', async () => {
      await fs.promises.mkdir(path.join(root, 'reports'), { recursive: true });
      await fs.promises.copyFile(path.join(FIXTURES_DIR, 'q3-sales-by-rep.xlsx'), path.join(root, 'reports', 'q3.xlsx'));
      const ipcMain = fakeIpcMain();
      registerDocCommentsHandlers(ipcMain as any, deps);
      const cellSelector: CommentSelector = { kind: 'cell', selector: { type: 'CellSelector', cell: 'A1', sheet: 'Q3' } as CellSelector };
      const added = await ipcMain.call(IPC.DOC_COMMENTS_ADD, { path: 'reports/q3.xlsx', projectRoot: root, selector: cellSelector, text: 'x', author: 'user' });
      expect(added.ok).toBe(true);
      const id = added.id;

      const edited = await ipcMain.call(IPC.DOC_COMMENTS_EDIT, { path: 'reports/q3.xlsx', projectRoot: root, id, text: 'edited via IPC' });
      expect(edited).toEqual({ ok: true, text: 'edited via IPC' });

      await expect(ipcMain.call(IPC.DOC_COMMENTS_DELETE, { path: 'reports/q3.xlsx', projectRoot: root, id })).resolves.toEqual({ ok: true });
      const afterDelete = await ipcMain.call(IPC.DOC_COMMENTS_LIST, { path: 'reports/q3.xlsx', projectRoot: root });
      expect(afterDelete.comments.some((c: any) => c.id === id)).toBe(false);

      const sidecarPath = path.join(root, '.youcoded', 'comments', 'reports', 'q3.xlsx.json');
      await expect(fs.promises.access(sidecarPath)).rejects.toThrow();
    });

    it('an id this file does not have refuses honestly, on both channels and every format', async () => {
      await fs.promises.mkdir(path.join(root, 'docs'), { recursive: true });
      await fs.promises.copyFile(path.join(FIXTURES_DIR, 'launch-brief.docx'), path.join(root, 'docs', 'launch-brief.docx'));
      const ipcMain = fakeIpcMain();
      registerDocCommentsHandlers(ipcMain as any, deps);
      await expect(ipcMain.call(IPC.DOC_COMMENTS_EDIT, { path: 'docs/launch-brief.docx', projectRoot: root, id: 'w-999', text: 'x' }))
        .resolves.toEqual({ ok: false, error: 'comment-not-found' });
      await expect(ipcMain.call(IPC.DOC_COMMENTS_DELETE, { path: 'docs/launch-brief.docx', projectRoot: root, id: 'w-999' }))
        .resolves.toEqual({ ok: false, error: 'comment-not-found' });
    });
  });

  it('a caller that omits path gets a distinct missing-field refusal, never a throw or a coerced "undefined" string (F2)', async () => {
    // `String(undefined)` would be resolved as a real path, so a missing field is refused before the store.
    const ipcMain = fakeIpcMain();
    registerDocCommentsHandlers(ipcMain as any, deps);
    await expect(ipcMain.call(IPC.DOC_COMMENTS_REPLY, { projectRoot: root, id: 'c-x', text: 'x', author: 'user' }))
      .resolves.toEqual({ ok: false, error: 'missing-field', field: 'path' });
  });

  it('a caller that supplies path but omits id gets a missing-field refusal for id (F2)', async () => {
    const ipcMain = fakeIpcMain();
    registerDocCommentsHandlers(ipcMain as any, deps);
    await expect(ipcMain.call(IPC.DOC_COMMENTS_RESOLVE, { path: 'docs/plan.md', projectRoot: root, by: 'user' }))
      .resolves.toEqual({ ok: false, error: 'missing-field', field: 'id' });
  });

  describe('projectRoot gate (post-T3 build review, F1 — blocker)', () => {
    // The store's containment check cannot catch a forged root; the gate does.
    it('refuses "/" as projectRoot on every one of the ten mutation/list channels', async () => {
      const ipcMain = fakeIpcMain();
      registerDocCommentsHandlers(ipcMain as any, deps);
      const calls: Array<[string, any]> = [
        [IPC.DOC_COMMENTS_LIST, { path: 'docs/plan.md', projectRoot: '/' }],
        [IPC.DOC_COMMENTS_ADD, { path: 'docs/plan.md', projectRoot: '/', selector: CELL_SELECTOR, text: 'x', author: 'user' }],
        [IPC.DOC_COMMENTS_REPLY, { path: 'docs/plan.md', projectRoot: '/', id: 'c-x', text: 'x', author: 'user' }],
        [IPC.DOC_COMMENTS_RESOLVE, { path: 'docs/plan.md', projectRoot: '/', id: 'c-x', by: 'user' }],
        [IPC.DOC_COMMENTS_REOPEN, { path: 'docs/plan.md', projectRoot: '/', id: 'c-x', by: 'user' }],
        [IPC.DOC_COMMENTS_MOVE, { path: 'docs/plan.md', projectRoot: '/', id: 'c-x', newSelector: CELL_SELECTOR }],
        [IPC.DOC_COMMENTS_EDIT, { path: 'docs/plan.md', projectRoot: '/', id: 'c-x', text: 'x' }],
        [IPC.DOC_COMMENTS_EDIT_REPLY, { path: 'docs/plan.md', projectRoot: '/', id: 'c-x', replyId: 'c-x-r1', text: 'x' }],
        [IPC.DOC_COMMENTS_DELETE, { path: 'docs/plan.md', projectRoot: '/', id: 'c-x' }],
        [IPC.DOC_COMMENTS_DELETE_REPLY, { path: 'docs/plan.md', projectRoot: '/', id: 'c-x', replyId: 'c-x-r1' }],
      ];
      for (const [channel, payload] of calls) {
        const result = await ipcMain.call(channel, payload);
        expect(result, `${channel} did not refuse projectRoot: '/'`).toEqual({ ok: false, error: 'unknown-project-root' });
      }
    });

    it('refuses a temp directory that was never registered as a project (not "/", still unknown)', async () => {
      const forged = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-doc-comments-ipc-forged-'));
      try {
        const ipcMain = fakeIpcMain();
        registerDocCommentsHandlers(ipcMain as any, deps);
        const result = await ipcMain.call(IPC.DOC_COMMENTS_ADD, {
          path: 'docs/plan.md', projectRoot: forged, selector: CELL_SELECTOR, text: 'x', author: 'user',
        });
        expect(result).toEqual({ ok: false, error: 'unknown-project-root' });
      } finally {
        await fs.promises.rm(forged, { recursive: true, force: true });
      }
    });

    it('refuses watch/unwatch for an unknown projectRoot too', async () => {
      const ipcMain = fakeIpcMain();
      registerDocCommentsHandlers(ipcMain as any, deps);
      await expect(ipcMain.call(IPC.DOC_COMMENTS_WATCH, { path: 'docs/plan.md', projectRoot: '/' }))
        .resolves.toEqual({ ok: false, error: 'unknown-project-root' });
      await expect(ipcMain.call(IPC.DOC_COMMENTS_UNWATCH, { path: 'docs/plan.md', projectRoot: '/' }))
        .resolves.toEqual({ ok: false, error: 'unknown-project-root' });
    });

    it('a legitimate projectRoot (this suite’s own live-session-cwd temp dir) keeps working — the gate only refuses UNKNOWN roots', async () => {
      const ipcMain = fakeIpcMain();
      registerDocCommentsHandlers(ipcMain as any, deps);
      const added = await ipcMain.call(IPC.DOC_COMMENTS_ADD, {
        path: 'docs/plan.md', projectRoot: root, selector: CELL_SELECTOR, text: 'legit', author: 'user',
      });
      expect(added).toEqual({ ok: true, id: expect.any(String) });
    });
  });

  // `docComments:watch` needs the same `authorizeBytesRead` gate as the other no-projectRoot entry points, or
  // a caller can watch any absolute .docx/.xlsx. Mirrors doc-comments-remote-relay.test.ts.
  describe('fallback (no projectRoot) source-file gate (F1 blocker, Gate 2)', () => {
    it('refuses to watch an untracked absolute .docx path with no projectRoot', async () => {
      const untrackedDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-doc-comments-ipc-untracked-'));
      try {
        const loose = path.join(untrackedDir, 'untracked.docx');
        await fs.promises.copyFile(path.join(FIXTURES_DIR, 'launch-brief.docx'), loose);
        const ipcMain = fakeIpcMain();
        registerDocCommentsHandlers(ipcMain as any, deps);
        // No projectRoot in the payload at all — the fallback path — so
        // Gate 1 (refuseUnknownProjectRoot) never even runs; Gate 2
        // (authorizeBytesRead) is what must refuse this.
        await expect(ipcMain.call(IPC.DOC_COMMENTS_WATCH, { path: loose }))
          .resolves.toEqual({ ok: false, error: 'path-not-tracked' });
      } finally {
        await fs.promises.rm(untrackedDir, { recursive: true, force: true });
      }
    });

    it('the identical untracked path with a real projectRoot is unaffected by Gate 2 (judged by ordinary containment instead)', async () => {
      await fs.promises.mkdir(path.join(root, 'docs'), { recursive: true });
      await fs.promises.copyFile(path.join(FIXTURES_DIR, 'launch-brief.docx'), path.join(root, 'docs', 'launch-brief.docx'));
      const ipcMain = fakeIpcMain();
      registerDocCommentsHandlers(ipcMain as any, deps);
      await expect(ipcMain.call(IPC.DOC_COMMENTS_WATCH, { path: 'docs/launch-brief.docx', projectRoot: root }))
        .resolves.toEqual({ ok: true });
    });
  });

  it('broadcasts docComments:changed to every webContents, un-filtered', async () => {
    const ipcMain = fakeIpcMain();
    registerDocCommentsHandlers(ipcMain as any, deps);
    // No pre-created .youcoded/comments/: watchComments() must create it before chokidar starts, or a fresh
    // project's first comment is missed.
    const watched = await ipcMain.call(IPC.DOC_COMMENTS_WATCH, { path: 'docs/live.md', projectRoot: root });
    expect(watched.ok).toBe(true);
    // Retried: the FIRST write also creates .youcoded/comments/, which chokidar may still be arming
    // (project-watcher.test.ts's untilLive()).
    const deadline = Date.now() + 12_500;
    let sawChange = false;
    for (let attempt = 0; Date.now() < deadline && !sawChange; attempt++) {
      await addComment({ path: 'docs/live.md', projectRoot: root, selector: CELL_SELECTOR, text: `x${attempt}`, author: 'user' });
      const attemptDeadline = Date.now() + 2500;
      while (Date.now() < attemptDeadline) {
        if (deps.sent.some((s) => s.channel === IPC.DOC_COMMENTS_CHANGED)) { sawChange = true; break; }
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    expect(sawChange).toBe(true);
    const evt = deps.sent.find((s) => s.channel === IPC.DOC_COMMENTS_CHANGED);
    // `projectRoot` lets a renderer tell apart two projects sharing a relative path.
    expect(evt.payload).toEqual({ path: 'docs/live.md', projectRoot: root });
  });

  it('unwatch stops the push and drops the ref on renderer destroy', async () => {
    const ipcMain = fakeIpcMain();
    registerDocCommentsHandlers(ipcMain as any, deps);
    const e = fakeEvent(7);
    await ipcMain.call(IPC.DOC_COMMENTS_WATCH, { path: 'docs/gone.md', projectRoot: root }, e);
    e.__fireDestroyed(); // a crashed renderer never sends unwatch
    deps.sent.length = 0;
    await addComment({ path: 'docs/gone.md', projectRoot: root, selector: CELL_SELECTOR, text: 'x', author: 'user' });
    // settle (negative assertion): no change push may reach the destroyed renderer.
    await new Promise((r) => setTimeout(r, 1200));
    expect(deps.sent.some((s) => s.channel === IPC.DOC_COMMENTS_CHANGED)).toBe(false);
  });

  // WHY: unwatch must release what watch registered, not re-run the gate, or a root that stops being
  // recognised leaks the watcher.
  it('unwatch still releases the watch after the project root stops being recognised', async () => {
    const ipcMain = fakeIpcMain();
    let known = [root];
    registerDocCommentsHandlers(ipcMain as any, { ...deps, sessionRoots: () => known });
    const e = fakeEvent(9);
    await ipcMain.call(IPC.DOC_COMMENTS_WATCH, { path: 'docs/live2.md', projectRoot: root }, e);
    known = [];
    await ipcMain.call(IPC.DOC_COMMENTS_UNWATCH, { path: 'docs/live2.md', projectRoot: root }, e);
    known = [root];
    deps.sent.length = 0;
    await addComment({ path: 'docs/live2.md', projectRoot: root, selector: CELL_SELECTOR, text: 'x', author: 'user' });
    // settle (negative assertion): nothing may be pushed to a window that unwatched the file.
    await new Promise((r) => setTimeout(r, 1200));
    expect(deps.sent.some((s) => s.channel === IPC.DOC_COMMENTS_CHANGED)).toBe(false);
  });
});
