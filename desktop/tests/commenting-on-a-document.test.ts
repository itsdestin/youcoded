// A person (or the assistant) commenting on a document: every docComments:* channel, driven through the real channel
// table, store, Word/Excel writers and project-root gate. Plain files keep a JSON sidecar; Word/Excel files keep the
// comment inside the file; a file open in Office goes through its editor; unknown folders and paths are refused.
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';

// WHY hoisted: the folder picker saves "Home" as a known folder into the shared test home the first time any test lists
// folders, which would make "$HOME is refused" order-dependent. This file's home must be set before anything loads.
const ownHome = vi.hoisted(() => {
  const fsMod = require('fs'); const osMod = require('os'); const pathMod = require('path');
  const dir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'ycd-doc-comments-home-'));
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = dir; process.env.USERPROFILE = dir;
  return { dir, saved };
});
import fs from 'fs';
import os from 'os';
import path from 'path';
import { readStripped } from './helpers/guard-scope';
import { CELL_A1, SHEET_Q3_A1, WORD_QUOTE, sheetCell, textQuote, copyFixture, exists, makeRoot, writeUntilSeen } from './helpers/doc-comments-rig';
import { wireDocCommentsPush } from '../src/main/doc-comments/ipc-handlers';
import { registerDesktopChannels } from '../src/main/ipc/channel-table';
import { IPC as BACKEND } from '../src/shared/backend-contract';
import { addComment } from '../src/main/doc-comments/doc-comments-store';
import { __resetDocCommentsWatcherForTest } from '../src/main/doc-comments/doc-comments-watcher';
import {
  nativeFormatFor, listNativeComments, nativeComments, OUTSIDE_FILE_APPROVED,
} from '../src/main/doc-comments/doc-comments-dispatch';
import { readDocxComments } from '../src/main/doc-comments/docx-comments';
import { setLiveCommentsRouter, EditorNotReady, type Ask, type LiveComment, type LiveOp, type LiveCommentsRouter } from '../src/main/doc-comments/live-comments';

afterAll(() => {
  process.env.HOME = ownHome.saved.HOME; process.env.USERPROFILE = ownHome.saved.USERPROFILE;
  fs.rmSync(ownHome.dir, { recursive: true, force: true });
});

/** The docComments channels under their short names (LIST, ADD, …). */
const IPC = Object.fromEntries(Object.entries(BACKEND).filter(([k]) => k.startsWith('DOC_COMMENTS_')).map(([k, v]) => [k.slice('DOC_COMMENTS_'.length), v])) as
  Record<'LIST' | 'ADD' | 'REPLY' | 'RESOLVE' | 'REOPEN' | 'MOVE' | 'EDIT' | 'EDIT_REPLY' | 'DELETE' | 'DELETE_REPLY' | 'WATCH' | 'UNWATCH' | 'CHANGED', string>;

/** Records each handler by channel name; `call` plays the window (or phone) that invoked it. */
function fakeIpcMain() {
  const handlers = new Map<string, (e: any, payload: any) => Promise<any>>();
  return {
    handle: (channel: string, fn: any) => { handlers.set(channel, fn); },
    call: (channel: string, payload: any, e: any = fakeEvent()) => handlers.get(channel)!(e, payload),
  };
}
function fakeEvent(senderId = 1) {
  const listeners = new Map<string, () => void>();
  return { sender: { id: senderId, once: (evt: string, cb: () => void) => listeners.set(evt, cb) }, __fireDestroyed: () => listeners.get('destroyed')?.() };
}

describe('comments over the document-comments channels', () => {
  let root: string;
  let done: () => Promise<void>;
  let sent: Array<{ channel: string; payload: any }>;
  let ipcMain: ReturnType<typeof fakeIpcMain>;
  let known: string[]; // the folders the app currently recognises; a test can empty it to play "the project is no longer known"
  const call = (channel: string, payload: any, e?: any) => ipcMain.call(channel, payload, e);

  beforeEach(async () => {
    ({ root, done } = await makeRoot('ycd-doc-comments-ipc-'));
    sent = []; known = [root];
    const deps = {
      getAllWebContents: () => [{ isDestroyed: () => false, send: (channel: string, payload: any) => sent.push({ channel, payload }) }],
      // A bare temp folder is only "known" because a live chat runs there, as a real window supplies it.
      sessionRoots: () => known,
    };
    ipcMain = fakeIpcMain();
    wireDocCommentsPush(deps);
    const docOnly = { handle: (channel: string, fn: any) => { if (channel.startsWith('docComments:')) ipcMain.handle(channel, fn); }, on: () => {} };
    registerDesktopChannels(docOnly, () => null, () => {}, () => ({ sessionManager: {} as any, sendToWindows: () => {}, sendToPhones: () => {}, sessionRoots: deps.sessionRoots }));
  });
  afterEach(async () => {
    __resetDocCommentsWatcherForTest();
    await done();
  });

  /** A payload for each of the ten list/mutation channels against one path and root. */
  const tenCalls = (p: string, projectRoot: string): Array<[string, any]> => [
    [IPC.LIST, { path: p, projectRoot }],
    [IPC.ADD, { path: p, projectRoot, selector: CELL_A1, text: 'x', author: 'user' }],
    [IPC.REPLY, { path: p, projectRoot, id: 'c-x', text: 'x', author: 'user' }],
    [IPC.RESOLVE, { path: p, projectRoot, id: 'c-x', by: 'user' }],
    [IPC.REOPEN, { path: p, projectRoot, id: 'c-x', by: 'user' }],
    [IPC.MOVE, { path: p, projectRoot, id: 'c-x', newSelector: CELL_A1 }],
    [IPC.EDIT, { path: p, projectRoot, id: 'c-x', text: 'x' }],
    [IPC.EDIT_REPLY, { path: p, projectRoot, id: 'c-x', replyId: 'c-x-r1', text: 'x' }],
    [IPC.DELETE, { path: p, projectRoot, id: 'c-x' }],
    [IPC.DELETE_REPLY, { path: p, projectRoot, id: 'c-x', replyId: 'c-x-r1' }],
  ];
  const list = (p: string) => call(IPC.LIST, { path: p, projectRoot: root });

  it('a plain file: add, reply, edit, resolve, reopen, move, delete — all stored in a sidecar, including for a comment never listed in this run', async () => {
    const p = 'docs/plan.md';
    // Seeded straight into the store (no warm cache), then driven through the channels.
    const cold = await addComment({ path: 'docs/cold.md', projectRoot: root, selector: CELL_A1, text: 'seed', author: 'user' });
    if (!cold.ok) throw new Error('setup');
    const coldArgs = { path: 'docs/cold.md', projectRoot: root, id: cold.id };
    expect(await call(IPC.REPLY, { ...coldArgs, text: 'hi', author: 'assistant' })).toMatchObject({ ok: true });
    expect(await call(IPC.RESOLVE, { ...coldArgs, by: 'assistant' })).toEqual({ ok: true });
    expect(await call(IPC.REOPEN, { ...coldArgs, by: 'user' })).toEqual({ ok: true });
    expect(await call(IPC.MOVE, { ...coldArgs, newSelector: CELL_A1 })).toEqual({ ok: true });

    // The renderer mints the id; the handler must forward it rather than mint its own.
    const callerId = 'c-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    expect(await call(IPC.ADD, { path: p, projectRoot: root, selector: CELL_A1, text: 'original', author: 'user', id: callerId })).toEqual({ ok: true, id: callerId });
    const replied = await call(IPC.REPLY, { path: p, projectRoot: root, id: callerId, text: 'a reply', author: 'user' });
    expect(replied).toEqual({ ok: true, reply: expect.objectContaining({ text: 'a reply', author: 'user' }) });
    const replyId = replied.reply.id;
    expect(await call(IPC.EDIT, { path: p, projectRoot: root, id: callerId, text: 'rewritten' })).toEqual({ ok: true });
    expect(await call(IPC.EDIT_REPLY, { path: p, projectRoot: root, id: callerId, replyId, text: 'reply rewritten' }))
      .toEqual({ ok: true, reply: expect.objectContaining({ text: 'reply rewritten' }) });
    const afterEdit = (await list(p)).comments[0];
    expect(afterEdit).toMatchObject({ id: callerId, text: 'rewritten' });
    expect(afterEdit.replies[0]).toMatchObject({ text: 'reply rewritten' });
    expect(await exists(path.join(root, '.youcoded', 'comments', 'docs', 'plan.md.json'))).toBe(true);

    expect(await call(IPC.DELETE_REPLY, { path: p, projectRoot: root, id: callerId, replyId })).toEqual({ ok: true });
    expect((await list(p)).comments[0].replies).toEqual([]);
    expect(await call(IPC.DELETE, { path: p, projectRoot: root, id: callerId })).toEqual({ ok: true });
    expect((await list(p)).comments).toEqual([]);
  });

  it.each([
    ['entirely absent', undefined],
    ['without a recognized kind', { kind: 'bogus', selector: {} }],
    ['without its inner selector object', { kind: 'cell' }],
  ])('refuses a new comment whose selector is %s, and stores nothing', async (_label, selector) => {
    // Android refuses these before storing; desktop once persisted a selector-less comment.
    const result = await call(IPC.ADD, { path: 'docs/plan.md', projectRoot: root, selector, text: 'hello', author: 'user' });
    expect(result).toEqual({ ok: false, error: 'missing-field', field: 'selector' });
    expect((await list('docs/plan.md')).comments ?? []).toHaveLength(0);
    // ...but a selector missing only INNER fields is accepted, because Android defaults those.
    expect((await call(IPC.ADD, { path: 'docs/plan.md', projectRoot: root, selector: { kind: 'text', selector: {} }, text: 'hello', author: 'user' })).ok).toBe(true);
  });

  it('a request with no path, or no id, is refused as a missing field — never coerced to the text "undefined"', async () => {
    expect(await call(IPC.REPLY, { projectRoot: root, id: 'c-x', text: 'x', author: 'user' })).toEqual({ ok: false, error: 'missing-field', field: 'path' });
    expect(await call(IPC.RESOLVE, { path: 'docs/plan.md', projectRoot: root, by: 'user' })).toEqual({ ok: false, error: 'missing-field', field: 'id' });
  });

  // Word and Excel: the same actions write inside the file. The Excel file's own legacy Notes are never shown, so a
  // thread is added first.
  it.each([
    {
      format: 'Word', fixture: 'launch-brief.docx', rel: 'docs/launch-brief.docx', selector: WORD_QUOTE, idShape: /^w-/,
      movedTo: WORD_QUOTE, moved: { ok: true }, badSelector: CELL_A1, missingId: 'w-999', startsWith: 'comments', replyEdits: true,
    },
    {
      format: 'Excel', fixture: 'q3-sales-by-rep.xlsx', rel: 'reports/q3.xlsx', selector: SHEET_Q3_A1, idShape: /^xt-/,
      movedTo: sheetCell('C2'), moved: { ok: true, id: expect.stringMatching(/^xt-\d+-C2-/) }, badSelector: undefined, missingId: 'x-999-Z99', startsWith: 'empty', replyEdits: false,
    },
  ])('$format file: every action writes inside the file, never a sidecar', async (c) => {
    await copyFixture(root, c.fixture, c.rel);
    const before = await list(c.rel);
    expect(before.ok).toBe(true);
    if (c.startsWith === 'empty') expect(before.comments).toEqual([]); else expect(before.comments.length).toBeGreaterThan(0);

    const added = await call(IPC.ADD, { path: c.rel, projectRoot: root, selector: c.selector, text: 'x', author: 'user' });
    expect(added).toEqual({ ok: true, id: expect.stringMatching(c.idShape), text: 'x' });
    const id = added.id;
    const replied = await call(IPC.REPLY, { path: c.rel, projectRoot: root, id, text: 'thanks', author: 'user' });
    expect(replied).toEqual({ ok: true, reply: expect.objectContaining({ text: 'thanks', author: 'user' }) });
    expect(replied.reply.id.startsWith(`${id}-r`)).toBe(true);
    expect(await call(IPC.RESOLVE, { path: c.rel, projectRoot: root, id, by: 'user' })).toEqual({ ok: true });
    expect(await call(IPC.REOPEN, { path: c.rel, projectRoot: root, id, by: 'user' })).toEqual({ ok: true });
    // Excel hands back the FRESH id (it embeds the new cell); Word keeps its own.
    const moved = await call(IPC.MOVE, { path: c.rel, projectRoot: root, id, newSelector: c.movedTo });
    expect(moved).toEqual(c.moved);
    const liveId = moved.id ?? id;
    expect(await call(IPC.EDIT, { path: c.rel, projectRoot: root, id: liveId, text: 'edited' })).toEqual({ ok: true, text: 'edited' });
    // Editing/removing a single reply is a Word-and-plain-file feature (the Excel writer has no such path).
    if (c.replyEdits) {
      expect(await call(IPC.EDIT_REPLY, { path: c.rel, projectRoot: root, id: liveId, replyId: replied.reply.id, text: 'reply edited' }))
        .toEqual({ ok: true, reply: expect.objectContaining({ text: 'reply edited' }) });
    }
    const shown = (await list(c.rel)).comments.find((x: any) => x.id === liveId);
    expect(shown).toMatchObject({ text: 'edited' });
    if (c.replyEdits) {
      expect(shown.replies.map((r: any) => r.text)).toEqual(['reply edited']);
      expect(await call(IPC.DELETE_REPLY, { path: c.rel, projectRoot: root, id: liveId, replyId: replied.reply.id })).toEqual({ ok: true });
    }
    expect(await call(IPC.DELETE, { path: c.rel, projectRoot: root, id: liveId })).toEqual({ ok: true });
    expect((await list(c.rel)).comments.some((x: any) => x.id === liveId)).toBe(false);

    // An id this file does not have is refused honestly, on every channel that takes one.
    for (const [channel, extra] of [[IPC.REPLY, { text: 'x', author: 'user' }], [IPC.EDIT, { text: 'x' }], [IPC.DELETE, {}]] as Array<[string, object]>) {
      expect(await call(channel, { path: c.rel, projectRoot: root, id: c.missingId, ...extra })).toEqual({ ok: false, error: 'comment-not-found' });
    }
    // A cell selector reaching a Word file is a caller bug: refused, not coerced.
    if (c.badSelector) expect(await call(IPC.ADD, { path: c.rel, projectRoot: root, selector: c.badSelector, text: 'x', author: 'user' })).toEqual({ ok: false, error: 'invalid-selector' });
    expect(await exists(path.join(root, '.youcoded', 'comments', `${c.rel}.json`))).toBe(false);
  });

  it('a .txt shortcut pointing at a real Word file is treated as the Word file it is, not as plain text', async () => {
    // WHY: the file kind was once decided from the name the caller typed, so the comment landed in an unused sidecar.
    await copyFixture(root, 'launch-brief.docx', 'docs/launch-brief.docx');
    try { await fs.promises.symlink(path.join(root, 'docs', 'launch-brief.docx'), path.join(root, 'docs', 'notes.txt')); } catch { return; }
    const added = await call(IPC.ADD, { path: 'docs/notes.txt', projectRoot: root, selector: WORD_QUOTE, text: 'via shortcut', author: 'user' });
    expect(added).toEqual({ ok: true, id: expect.stringMatching(/^w-/), text: 'via shortcut' }); // Word-shaped id: the Word writer ran
    expect((await list('docs/launch-brief.docx')).comments.some((c: any) => c.text === 'via shortcut')).toBe(true);
    expect(await exists(path.join(root, '.youcoded', 'comments', 'docs', 'notes.txt.json'))).toBe(false);
  });

  it('refuses a path that climbs out of the project, or a shortcut that leads out, on every channel that names a file', async () => {
    for (const [channel, payload] of tenCalls('../../../../../../etc/passwd', root)) {
      expect(await call(channel, payload), `${channel} did not refuse the climb`).toEqual({ ok: false, error: 'path-outside-project' });
    }
    const secret = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-doc-comments-secret-'));
    try {
      await fs.promises.writeFile(path.join(secret, 'x.md'), 'do not comment on me');
      await fs.promises.symlink(path.join(secret, 'x.md'), path.join(root, 'escape.md'));
      for (const [channel, payload] of tenCalls('escape.md', root).slice(2)) { // LIST and ADD excluded, as before
        expect(await call(channel, payload), `${channel} followed the shortcut out`).toEqual({ ok: false, error: 'path-outside-project' });
      }
    } catch (e: any) { if (e?.code !== 'EPERM') throw e; } finally { await fs.promises.rm(secret, { recursive: true, force: true }); }
  });

  it('refuses a folder the app does not know (the root, the home folder, a stray temp folder) on every channel, watch and unwatch included', async () => {
    // WHY: containment only proves `path` is inside WHATEVER root it is given, so a forged root went unnoticed.
    const forged = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-doc-comments-ipc-forged-'));
    try {
      for (const bad of ['/', os.homedir(), forged]) {
        for (const [channel, payload] of [...tenCalls('docs/plan.md', bad), [IPC.WATCH, { path: 'docs/plan.md', projectRoot: bad }], [IPC.UNWATCH, { path: 'docs/plan.md', projectRoot: bad }]] as Array<[string, any]>) {
          expect(await call(channel, payload), `${channel} accepted root ${bad}`).toEqual({ ok: false, error: 'unknown-project-root' });
        }
      }
    } finally { await fs.promises.rm(forged, { recursive: true, force: true }); }
  });

  it('with no project folder named, an untracked Word/Excel file is refused for every action, but a normal project file is not', async () => {
    // Outside every folder the app knows: a file in an open chat's own folder is readable on the computer.
    const elsewhere = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-doc-comments-untracked-'));
    const loose = await copyFixture(elsewhere, 'launch-brief.docx', 'untracked.docx');
    const looseX = await copyFixture(elsewhere, 'q3-sales-by-rep.xlsx', 'untracked.xlsx');
    await copyFixture(root, 'launch-brief.docx', 'untracked.docx');
    expect(await call(IPC.LIST, { path: path.join(root, 'untracked.docx') })).toMatchObject({ ok: true });
    for (const p of [loose, looseX]) {
      for (const [channel, payload] of [[IPC.LIST, { path: p }], [IPC.WATCH, { path: p }], [IPC.ADD, { path: p, selector: CELL_A1, text: 'x', author: 'user' }], [IPC.REPLY, { path: p, id: 'w-0', text: 'x', author: 'user' }]] as Array<[string, any]>) {
        expect(await call(channel, payload), `${channel} ${p}`).toEqual({ ok: false, error: 'path-not-tracked' });
      }
    }
    // The same file named with a real project folder is judged by ordinary containment instead.
    expect(await call(IPC.WATCH, { path: 'untracked.docx', projectRoot: root })).toEqual({ ok: true });
    await fs.promises.rm(elsewhere, { recursive: true, force: true });
  });

  it('a Word/Excel file outside any project works only with the outside-file card approval — a look-alike value from a window is not enough', async () => {
    const loose = path.join(root, 'outside.docx');
    await copyFixture(root, 'launch-brief.docx', 'outside.docx');
    const looseX = path.join(root, 'outside.xlsx');
    await copyFixture(root, 'q3-sales-by-rep.xlsx', 'outside.xlsx');
    // A window or the remote socket can only send plain data, never the symbol.
    expect(await listNativeComments('docx', { path: loose, outsideApproval: 'outside-file-approved' as never })).toEqual({ ok: false, error: 'path-not-tracked' });
    expect(await nativeComments.add('docx', { path: loose, outsideApproval: String(OUTSIDE_FILE_APPROVED) as never, selector: WORD_QUOTE, text: 'x', author: 'assistant' }))
      .toEqual({ ok: false, error: 'path-not-tracked' });
    expect((await nativeComments.add('docx', { path: loose, outsideApproval: OUTSIDE_FILE_APPROVED, selector: WORD_QUOTE, text: 'approved note', author: 'assistant' })).ok).toBe(true);
    const listed = await listNativeComments('docx', { path: loose, outsideApproval: OUTSIDE_FILE_APPROVED });
    expect(listed.ok && listed.comments.some((c) => c.text === 'approved note')).toBe(true);
    expect((await nativeComments.add('xlsx', { path: looseX, outsideApproval: OUTSIDE_FILE_APPROVED, selector: SHEET_Q3_A1 as never, text: 'approved cell note', author: 'assistant' })).ok).toBe(true);
    const listedX = await listNativeComments('xlsx', { path: looseX, outsideApproval: OUTSIDE_FILE_APPROVED });
    expect(listedX.ok && listedX.comments.some((c) => c.text === 'approved cell note')).toBe(true);
  });

  it('the file kind is read from the name case-insensitively, and a trailing dot/space only counts on Windows', () => {
    // WHY: Windows strips a trailing '.'/' ' off a path component, so `brief.docx.` really is `brief.docx` there.
    const real = process.platform;
    try {
      expect([nativeFormatFor('docs/plan.DOCX'), nativeFormatFor('reports/q3.xlsx'), nativeFormatFor('notes/todo.md')]).toEqual(['docx', 'xlsx', null]);
      Object.defineProperty(process, 'platform', { value: 'win32' });
      expect([nativeFormatFor('docs/brief.docx.'), nativeFormatFor('docs/brief.docx.. '), nativeFormatFor('reports/q3.xlsx.'), nativeFormatFor('notes/todo.md.')]).toEqual(['docx', 'docx', 'xlsx', null]);
      Object.defineProperty(process, 'platform', { value: 'linux' });
      expect([nativeFormatFor('docs/brief.docx.'), nativeFormatFor('docs/brief.docx ')]).toEqual([null, null]);
    } finally { Object.defineProperty(process, 'platform', { value: real }); }
  });

  it('a change made anywhere is pushed to every window with the project it belongs to', async () => {
    // Deliberately no pre-created .youcoded/comments: the very first comment is the case the watch pre-creates it for.
    expect((await call(IPC.WATCH, { path: 'docs/live.md', projectRoot: root })).ok).toBe(true);
    const changed = () => sent.filter((s) => s.channel === IPC.CHANGED);
    await writeUntilSeen(
      (n) => addComment({ path: 'docs/live.md', projectRoot: root, selector: CELL_A1, text: `x${n}`, author: 'user' }).then(() => undefined),
      () => changed().length > 0,
    );
    // The push carries projectRoot so two projects sharing a relative path can be told apart.
    expect(changed()[0].payload).toEqual({ path: 'docs/live.md', projectRoot: root });
  });

  it('a window that closed without unwatching gets no further pushes', async () => {
    const gone = fakeEvent(7);
    await call(IPC.WATCH, { path: 'docs/gone.md', projectRoot: root }, gone);
    gone.__fireDestroyed(); // a crashed window never sends unwatch
    sent.length = 0;
    await addComment({ path: 'docs/gone.md', projectRoot: root, selector: CELL_A1, text: 'x', author: 'user' });
    // settle (negative assertion): the dropped window's watch must produce no push for its own file.
    await new Promise((r) => setTimeout(r, 1200));
    expect(sent.filter((s) => s.channel === IPC.CHANGED)).toHaveLength(0);
  });

  // WHY: unwatch used to re-run the project-root gate / target resolution; once the root was no longer recognised the
  // refusal skipped the release and the watcher leaked. It must release the target that watch registered.
  it('unwatch still releases the watch after the project root stops being recognised', async () => {
    const e = fakeEvent(9);
    await call(IPC.WATCH, { path: 'docs/live2.md', projectRoot: root }, e);
    known = [];
    await call(IPC.UNWATCH, { path: 'docs/live2.md', projectRoot: root }, e);
    known = [root];
    sent.length = 0;
    await addComment({ path: 'docs/live2.md', projectRoot: root, selector: CELL_A1, text: 'x', author: 'user' });
    // settle (negative assertion): nothing may be pushed to a window that unwatched the file.
    await new Promise((r) => setTimeout(r, 1200));
    expect(sent.filter((s) => s.channel === IPC.CHANGED)).toHaveLength(0);
  });

  // WHY source-read: registerIpcHandlers needs a full Electron mock to run; this one call is what makes the comments
  // pane update live, and nothing else would notice it gone.
  it('the app start-up wires the change push', () => {
    expect(readStripped(path.join(__dirname, '..', 'src', 'main', 'ipc-handlers.ts'))).toMatch(/wireDocCommentsPush\(\{/);
  });
});

// While Office has a Word/Excel file open, reads and changes go through its editor (a write to the file would be erased
// by the editor's next autosave). The editor here stands in for the add-on's yc-comments.js (its own tests pin that side).
describe('comments on a file open in Office', () => {
  let root: string;
  let done: () => Promise<void>;
  beforeEach(async () => { ({ root, done } = await makeRoot('ycd-doc-comments-live-')); });
  afterEach(async () => { setLiveCommentsRouter(null); await done(); });

  function fakeEditor(initial: LiveComment[] = []) {
    const comments = initial.map((c) => ({ ...c, replies: [...c.replies] }));
    const ops: LiveOp[] = [];
    let n = 0;
    const ask: Ask = async (op) => {
      ops.push(op);
      const find = (id: string) => comments.find((c) => c.id === id);
      switch (op.kind) {
        case 'list': return { ok: true, comments: JSON.parse(JSON.stringify(comments)) };
        case 'add': {
          const c: LiveComment = { id: `e${++n}`, text: op.text, author: op.author, time: 1, solved: false, replies: [], quote: op.quote, sheet: op.cell ? op.sheet ?? 'Q3' : undefined, cell: op.cell?.toUpperCase(), guid: op.cell ? `{AAAA-${n}}` : undefined };
          comments.push(c);
          return { ok: true, id: c.id, guid: c.guid };
        }
        case 'reply': { const c = find(op.id); if (!c) return { ok: false, error: 'comment-not-found' }; c.replies.push({ text: op.text, author: op.author, time: 2 }); return { ok: true, index: c.replies.length - 1 }; }
        case 'resolve': { const c = find(op.id); if (!c) return { ok: false, error: 'comment-not-found' }; c.solved = true; return { ok: true }; }
        case 'edit': { find(op.id)!.text = op.text; return { ok: true }; }
        case 'delete-reply': { find(op.id)!.replies.splice(op.index, 1); return { ok: true }; }
        default: return { ok: false, error: 'unknown-op' };
      }
    };
    return { comments, ops, ask };
  }
  /** A router for one open file; `ready: false` makes it keep (queue) the request. */
  function routerFor(openPath: string, editor: ReturnType<typeof fakeEditor>, opts: { ready?: boolean } = {}): LiveCommentsRouter & { kept: Array<() => Promise<unknown>> } {
    const kept: Array<() => Promise<unknown>> = [];
    return {
      kept,
      async run(realPath, work, _fallback, { queueable }) {
        if (realPath !== openPath) return null;
        if (opts.ready === false) {
          if (!queueable) return null;
          kept.push(() => work(editor.ask));
          return { how: 'queued' };
        }
        try { return { how: 'live', value: await work(editor.ask) }; } catch (e) { if (e instanceof EditorNotReady) return { how: 'queued' }; throw e; }
      },
    };
  }
  /** The first comment the saved fixture holds, with the quote and author name the editor would show for it. */
  async function savedFirst(file: string) {
    const saved = await readDocxComments(await fs.promises.readFile(file), 'docs/brief.docx');
    if (!saved.ok) throw new Error('fixture');
    const first = saved.comments[0];
    return { first, name: first.author.slice('person:'.length), quote: first.selector.kind === 'text' ? first.selector.selector.exact : '' };
  }
  const args = { path: 'docs/brief.docx' };

  it('a Word file that is not open is written as before; an open one sends the add to the editor and leaves the file to it', async () => {
    const file = await copyFixture(root, 'launch-brief.docx', 'docs/brief.docx');
    const bytes = await fs.promises.readFile(file);
    setLiveCommentsRouter(routerFor('/somewhere/else.docx', fakeEditor()));
    const { quote } = await savedFirst(file);
    expect((await nativeComments.add('docx', { ...args, projectRoot: root, selector: textQuote(quote), text: 'On disk', author: 'assistant' })).ok).toBe(true);
    const after = await readDocxComments(await fs.promises.readFile(file), 'docs/brief.docx');
    expect(after.ok && after.comments.some((c) => c.text === 'On disk')).toBe(true);

    const untouched = await fs.promises.readFile(file);
    const editor = fakeEditor();
    setLiveCommentsRouter(routerFor(file, editor));
    expect(await nativeComments.add('docx', { ...args, projectRoot: root, selector: textQuote('launch'), text: 'Live', author: 'assistant' })).toEqual({ ok: true, id: 'oo-e1', text: 'Live' });
    expect(editor.ops).toContainEqual({ kind: 'add', text: 'Live', author: 'Assistant', quote: 'launch', occurrence: 0 });
    expect((await fs.promises.readFile(file)).equals(untouched)).toBe(true);
    expect(untouched.equals(bytes)).toBe(false); // the earlier on-disk add really did change the file
  });

  it('an open file is read from the editor (unsaved comments included), and ids from before it opened still name their comment', async () => {
    const file = await copyFixture(root, 'launch-brief.docx', 'docs/brief.docx');
    const { first, name, quote } = await savedFirst(file);
    const editor = fakeEditor([
      { id: 'e7', text: first.text, author: name, time: 5, solved: false, quote, replies: [] },
      { id: 'e8', text: 'Not saved yet', author: 'Assistant', time: 6, solved: false, quote: 'x', replies: [{ text: 'ok', author: 'You', time: 7 }] },
    ]);
    setLiveCommentsRouter(routerFor(file, editor));
    const r = await listNativeComments('docx', { ...args, projectRoot: root });
    if (!r.ok) throw new Error(r.error);
    expect(r.comments.map((c) => c.id)).toEqual(['oo-e7', 'oo-e8']);
    expect(r.comments[0].selector).toEqual(first.selector); // the saved one keeps its quote context
    expect(r.comments[1].author).toBe('person:Assistant');
    expect(r.comments[1].replies).toEqual([{ id: 'oo-e8-r1', author: 'person:You', text: 'ok', createdAt: 7 }]);

    const replied = await nativeComments.reply('docx', { ...args, projectRoot: root, id: first.id, text: 'Agreed', author: 'assistant' });
    expect(replied).toMatchObject({ ok: true, reply: { id: `${first.id}-r1`, text: 'Agreed', author: 'assistant' } });
    expect(editor.comments[0].replies).toEqual([{ text: 'Agreed', author: 'Assistant', time: 2 }]);
    expect(await nativeComments.resolve('docx', { ...args, projectRoot: root, id: 'w-99999', by: 'assistant' })).toEqual({ ok: false, error: 'comment-not-found' });
  });

  it('the reading view\'s edit and reply delete reach the editor, and a missing reply is refused', async () => {
    const file = await copyFixture(root, 'launch-brief.docx', 'docs/brief.docx');
    const editor = fakeEditor([{ id: 'e1', text: 'old', author: 'You', time: 1, solved: false, quote: 'q', replies: [{ text: 'r', author: 'Assistant', time: 2 }] }]);
    setLiveCommentsRouter(routerFor(file, editor));
    expect(await nativeComments.edit('docx', { ...args, projectRoot: root, id: 'oo-e1', text: 'new' })).toEqual({ ok: true, text: 'new' });
    expect(await nativeComments.deleteReply('docx', { ...args, projectRoot: root, id: 'oo-e1', replyId: 'oo-e1-r1' })).toEqual({ ok: true });
    expect(editor.comments[0]).toMatchObject({ text: 'new', replies: [] });
    expect(await nativeComments.deleteReply('docx', { ...args, projectRoot: root, id: 'oo-e1', replyId: 'oo-e1-r4' })).toEqual({ ok: false, error: 'reply-not-found' });
  });

  it('an editor that cannot answer yet keeps the change and says so; reading falls back to the file; the kept change lands once ready', async () => {
    const file = await copyFixture(root, 'launch-brief.docx', 'docs/brief.docx');
    const editor = fakeEditor();
    const router = routerFor(file, editor, { ready: false });
    setLiveCommentsRouter(router);
    expect(await nativeComments.add('docx', { ...args, projectRoot: root, selector: textQuote('launch'), text: 'Later', author: 'assistant' })).toEqual({ ok: true, queued: true });
    expect(editor.ops).toEqual([]);
    const listed = await listNativeComments('docx', { ...args, projectRoot: root });
    expect(listed.ok && listed.comments.every((c) => c.id.startsWith('w-'))).toBe(true);
    await router.kept[0]();
    expect(editor.comments.map((c) => c.text)).toEqual(['Later']);
  });

  it('an Excel comment added live gets the id the saved file will give it: xt-<sheetId>-<cell>-<guid>', async () => {
    const file = await copyFixture(root, 'q3-sales-by-rep.xlsx', 'reports/q3.xlsx');
    const editor = fakeEditor();
    setLiveCommentsRouter(routerFor(file, editor));
    const r = await nativeComments.add('xlsx', { path: 'reports/q3.xlsx', projectRoot: root, selector: { kind: 'cell', selector: { type: 'CellSelector', cell: 'b4' } }, text: 'Check', author: 'user' });
    expect(r.ok && 'id' in r && r.id).toMatch(/^xt-\d+-B4-AAAA-1$/);
    expect(editor.ops.find((o) => o.kind === 'add')).toMatchObject({ kind: 'add', cell: 'b4', author: 'You' });
    const listed = await listNativeComments('xlsx', { path: 'reports/q3.xlsx', projectRoot: root });
    if (!listed.ok) throw new Error(listed.error);
    expect(listed.comments.map((c) => c.id)).toEqual([(r as { id: string }).id]);
    expect(listed.comments[0].selector).toMatchObject({ kind: 'cell', selector: { cell: 'B4' } });
  });
});
