// The assistant's own comment tools (AddComment, ReadFileComments, ReplyToComment, ResolveComment, ReopenComment,
// MoveComment): they reach the plain-file sidecar or the Word/Excel file by the file's real kind, refuse anything outside
// the project, and ask permission by the file's real path for Word/Excel targets.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  ReadFileCommentsTool, ReplyToCommentTool, ResolveCommentTool, ReopenCommentTool, AddCommentTool, MoveCommentTool,
} from '../src/main/harness/tools/doc-comments-tools';
import type { ToolContext } from '../src/main/harness/tools/types';
import { parseToolArgs } from '../src/main/harness/tool-args';
import type { NativeTool } from '../src/main/harness/tools/types';
import { decidePermission } from '../src/main/harness/permission-engine';
import { addComment, listComments } from '../src/main/doc-comments/doc-comments-store';
import { CELL_A1, SHEET_Q3_A1, WORD_QUOTE, sheetCell, textQuote, copyFixture, exists, makeRoot, FIXTURES_DIR } from './helpers/doc-comments-rig';

let root: string;
let done: () => Promise<void>;
beforeEach(async () => { ({ root, done } = await makeRoot('ycd-doc-comments-tools-')); });
afterEach(() => done());
const makeCtx = (cwd: string): ToolContext => ({ sessionId: 'test', cwd, signal: new AbortController().signal, readRegistry: new Map(), todos: [] });
/** The comment id a tool states in its success text. */
const idIn = (text: string, shape: RegExp) => text.match(shape)?.[1] ?? '';

describe('the assistant comments on a file', () => {
  it('a plain file: add, read, reply, resolve, reopen and move all work, naming the comment the same way throughout', async () => {
    const ctx = makeCtx(root);
    const added = await AddCommentTool.execute({ path: 'docs/plan.md', selector: textQuote('hello', ' world'), text: 'Can we cut this?' }, ctx);
    expect(added.isError).toBeFalsy();
    const id = idIn(added.text, /id: (c-[0-9a-f-]+)\)/);
    expect(id).not.toBe('');
    const listed = await ReadFileCommentsTool.execute({ path: 'docs/plan.md' }, ctx);
    expect(listed.text).toEqual(expect.stringContaining(id));
    expect(listed.text).toContain('Can we cut this?');
    for (const [tool, args] of [
      [ReplyToCommentTool, { commentId: id, text: 'Yes, done.' }], [ResolveCommentTool, { commentId: id }],
    ] as const) expect((await (tool as any).execute({ path: 'docs/plan.md', ...args }, ctx)).isError).toBeFalsy();
    const after = await ReadFileCommentsTool.execute({ path: 'docs/plan.md' }, ctx);
    expect(after.text).toContain('resolved');
    expect(after.text).toContain('Yes, done.');
    expect((await ReopenCommentTool.execute({ path: 'docs/plan.md', commentId: id }, ctx)).isError).toBeFalsy();
    expect((await MoveCommentTool.execute({ path: 'docs/plan.md', commentId: id, newSelector: CELL_A1 }, ctx)).isError).toBeFalsy();
    const moved = await listComments({ path: 'docs/plan.md', projectRoot: root });
    expect(moved.ok && moved.comments[0]).toMatchObject({ selector: CELL_A1, resolved: false });

    // No comments is a plain statement, never an error; an unknown id is an honest error naming the tool.
    expect((await ReadFileCommentsTool.execute({ path: 'docs/empty.md' }, ctx)).isError).toBeFalsy();
    const missing = await ReplyToCommentTool.execute({ path: 'docs/plan.md', commentId: 'c-does-not-exist', text: 'x' }, ctx);
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain('ReplyToComment');
    expect(missing.text).toContain('comment-not-found');
  });

  it('a comment never listed in this run is reachable by path and id alone', async () => {
    const seeded = await addComment({ path: 'docs/cold.md', projectRoot: root, selector: CELL_A1, text: 'seed', author: 'user' });
    if (!seeded.ok) throw new Error('setup');
    const ctx = makeCtx(root);
    for (const r of [
      await ReplyToCommentTool.execute({ path: 'docs/cold.md', commentId: seeded.id, text: 'hi' }, ctx),
      await ResolveCommentTool.execute({ path: 'docs/cold.md', commentId: seeded.id }, ctx),
      await ReopenCommentTool.execute({ path: 'docs/cold.md', commentId: seeded.id }, ctx),
      await MoveCommentTool.execute({ path: 'docs/cold.md', commentId: seeded.id, newSelector: CELL_A1 }, ctx),
    ]) expect(r.isError).toBeFalsy();
  });

  const byId: [NativeTool<any>, Record<string, unknown>][] = [
    [ReplyToCommentTool, { text: 'ok' }], [ResolveCommentTool, {}], [ReopenCommentTool, {}], [MoveCommentTool, { newSelector: CELL_A1 }],
  ];
  it.each(byId)('%o takes the comment id handed back as "id", and refuses two different ids', (tool, extra) => {
    for (const input of [{ path: 'a.md', id: 'c-1', ...extra }, JSON.stringify({ path: 'a.md', id: 'c-1', ...extra })]) {
      const parsed = parseToolArgs(tool, input);
      expect(parsed.success).toBe(true);
      expect(parsed.data).toEqual({ path: 'a.md', commentId: 'c-1', ...extra });
    }
    expect(parseToolArgs(tool, { path: 'a.md', commentId: 'c-1', id: 'c-2', ...extra }).success).toBe(false);
  });

  it.each([
    ['Word', 'launch-brief.docx', 'docs/launch-brief.docx', WORD_QUOTE, /id: (w-[^)]+)\)/],
    ['Excel', 'q3-sales-by-rep.xlsx', 'reports/q3.xlsx', SHEET_Q3_A1, /id: (xt-[^)]+)\)/],
  ])('a %s file gets a comment inside the file, with an id of that file kind, readable back', async (_k, fixture, rel, selector, shape) => {
    await copyFixture(root, fixture, rel);
    const ctx = makeCtx(root);
    const added = await AddCommentTool.execute({ path: rel, selector, text: 'assistant note' }, ctx);
    expect(added.isError).toBeFalsy();
    expect(idIn(added.text, shape)).not.toBe('');
    expect((await ReadFileCommentsTool.execute({ path: rel }, ctx)).text).toContain('assistant note');
    expect(await exists(path.join(root, '.youcoded'))).toBe(false);
  });

  it('moving an Excel comment states its NEW id, and that id works for the next call', async () => {
    // WHY: the move once echoed the OLD id, so every follow-up paid for the slow whole-workbook search.
    await copyFixture(root, 'q3-sales-by-rep.xlsx', 'reports/q3-move.xlsx');
    const ctx = makeCtx(root);
    const oldId = idIn((await AddCommentTool.execute({ path: 'reports/q3-move.xlsx', selector: SHEET_Q3_A1, text: 'assistant note' }, ctx)).text, /id: (xt-[^)]+)\)/);
    // D10 is not one of this fixture's own legacy Notes (a move onto one is refused, which is not what this pins).
    const moved = await MoveCommentTool.execute({ path: 'reports/q3-move.xlsx', commentId: oldId, newSelector: sheetCell('D10') }, ctx);
    expect(moved.isError).toBeFalsy();
    const newId = idIn(moved.text, /new id: (xt-[^)]+)\)/);
    expect(newId).not.toBe('');
    expect(newId).not.toBe(oldId);
    expect((await ResolveCommentTool.execute({ path: 'reports/q3-move.xlsx', commentId: newId }, ctx)).isError).toBeFalsy();
  });

  it('refuses a path out of the project on every tool — climbing or through a shortcut — naming the tool and the reason', async () => {
    const ctx = makeCtx(root);
    const secret = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-doc-comments-tools-secret-'));
    let shortcut = false;
    try {
      await fs.promises.writeFile(path.join(secret, 'x.md'), 'do not comment on me');
      await fs.promises.symlink(path.join(secret, 'x.md'), path.join(root, 'escape.md'));
      shortcut = true;
    } catch { /* no symlink rights on this platform */ }
    try {
      for (const p of ['../../../../../../etc/passwd', ...(shortcut ? ['escape.md'] : [])]) {
        const runs: Array<[string, Promise<{ text: string; isError?: boolean }>]> = [
          ['AddComment', AddCommentTool.execute({ path: p, selector: CELL_A1, text: 'x' }, ctx)],
          ['ReplyToComment', ReplyToCommentTool.execute({ path: p, commentId: 'c-x', text: 'x' }, ctx)],
          ['ResolveComment', ResolveCommentTool.execute({ path: p, commentId: 'c-x' }, ctx)],
          ['ReopenComment', ReopenCommentTool.execute({ path: p, commentId: 'c-x' }, ctx)],
          ['MoveComment', MoveCommentTool.execute({ path: p, commentId: 'c-x', newSelector: CELL_A1 }, ctx)],
          ...(p.startsWith('..') ? [['ReadFileComments', ReadFileCommentsTool.execute({ path: p }, ctx)] as [string, Promise<{ text: string; isError?: boolean }>]] : []),
        ];
        for (const [name, run] of runs) {
          const r = await run;
          expect(r.isError, `${name} ${p}`).toBe(true);
          expect(r.text).toContain(name);
          expect(r.text).toContain('path-outside-project');
        }
      }
    } finally { await fs.promises.rm(secret, { recursive: true, force: true }); }
  });

  it('an absolute path outside the project (after the person approved it) is kept where the file really is — never filed under this project', async () => {
    const outside = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-doc-comments-tools-outside-'));
    try {
      const ctx = makeCtx(root);
      const md = path.join(outside, 'x.md');
      expect((await AddCommentTool.execute({ path: md, selector: textQuote('hello', ' world'), text: 'outside note' }, ctx)).isError).toBeFalsy();
      const fromStore = await listComments({ path: md });
      expect(fromStore.ok && fromStore.comments.map((c) => c.text)).toEqual(['outside note']);
      expect((await ReadFileCommentsTool.execute({ path: md }, ctx)).text).toContain('outside note');

      const docx = path.join(outside, 'brief.docx');
      await fs.promises.copyFile(path.join(FIXTURES_DIR, 'launch-brief.docx'), docx);
      expect((await AddCommentTool.execute({ path: docx, selector: WORD_QUOTE, text: 'outside word note' }, ctx)).isError).toBeFalsy();
      expect((await ReadFileCommentsTool.execute({ path: docx }, ctx)).text).toContain('outside word note');
      expect(await exists(path.join(root, '.youcoded'))).toBe(false);
    } finally { await fs.promises.rm(outside, { recursive: true, force: true }); }
  });

  it('a .txt shortcut to a real Word file is asked about, and written, as the Word file it is', async () => {
    const realDocx = await copyFixture(root, 'launch-brief.docx', 'docs/launch-brief.docx');
    const link = path.join(root, 'docs', 'notes.txt');
    try { await fs.promises.symlink(realDocx, link); } catch { return; }
    const ctx = makeCtx(root);
    // The permission subject is the REAL path (so a *.docx rule still matches), never the disguised name or undefined.
    expect(AddCommentTool.permissionSubject({ path: link, selector: WORD_QUOTE, text: 'x' } as any)).toBe(await fs.promises.realpath(realDocx));
    const added = await AddCommentTool.execute({ path: link, selector: WORD_QUOTE, text: 'via disguised symlink' }, ctx);
    expect(idIn(added.text, /id: (w-[^)]+)\)/)).not.toBe(''); // a Word-shaped id: the Word writer ran, not the sidecar
    expect((await ReadFileCommentsTool.execute({ path: link }, ctx)).text).toContain('via disguised symlink');
    // A workspace-relative path cannot be resolved here (no folder is passed in), so it is judged on its own string.
    expect(AddCommentTool.permissionSubject({ path: 'docs/notes.txt', selector: CELL_A1, text: 'x' } as any)).toBeUndefined();
  });
});

describe('asking permission to comment', () => {
  const docx = () => path.join(root, 'docs', 'brief.docx');
  const xlsx = () => path.join(root, 'reports', 'q3.xlsx');
  const md = () => path.join(root, 'docs', 'plan.md');

  it('a Word/Excel target is asked about by its real path, a plain file is not, and reading is never asked about', () => {
    for (const tool of [ReplyToCommentTool, ResolveCommentTool, ReopenCommentTool, MoveCommentTool]) {
      expect(tool.permissionSubject({ path: docx(), commentId: 'w-1', text: 'x', newSelector: CELL_A1 } as any)).toBe(docx());
      expect(tool.permissionSubject({ path: xlsx(), commentId: 'x-1', text: 'x', newSelector: CELL_A1 } as any)).toBe(xlsx());
      expect(tool.permissionSubject({ path: md(), commentId: 'c-1', text: 'x', newSelector: CELL_A1 } as any)).toBeUndefined();
    }
    expect(AddCommentTool.permissionSubject({ path: docx(), selector: CELL_A1, text: 'x' } as any)).toBe(docx());
    expect(AddCommentTool.permissionSubject({ path: md(), selector: CELL_A1, text: 'x' } as any)).toBeUndefined();
    expect(ReadFileCommentsTool.permissionSubject({ path: docx() } as any)).toBeUndefined();
    expect(ReadFileCommentsTool.permissionSubject({ path: md() } as any)).toBeUndefined();
  });

  it('that subject changes the decision: a rule for the .docx path binds a Word comment but not a plain file; a trailing dot still counts on Windows', () => {
    const layers = { presetRules: [{ tool: 'ReplyToComment', pattern: docx(), action: 'deny' as const }], modeRules: [], denyList: [], rememberedRules: [] };
    const subjectOf = (p: string) => ReplyToCommentTool.permissionSubject({ path: p, commentId: 'w-1', text: 'x' } as any);
    expect(decidePermission('ReplyToComment', subjectOf(docx()), layers)).toEqual({ action: 'deny', denyListed: false });
    // No subject means tool-name-only matching; nothing matches, and the safe default is to ask — never a silent allow.
    expect(decidePermission('ReplyToComment', subjectOf(md()), layers)).toEqual({ action: 'ask', denyListed: false });

    const real = process.platform;
    try {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      expect(subjectOf(`${docx()}.`)).toBe(`${docx()}.`); // "brief.docx." on Windows is brief.docx
    } finally { Object.defineProperty(process, 'platform', { value: real }); }
  });

  it('the AddComment instructions tell the model to comment sparingly', () => {
    // Text sent to the model is behaviour: this drifting is how over-commenting quietly comes back.
    expect(AddCommentTool.description).toMatch(/sparingly/i);
    expect(AddCommentTool.description).toMatch(/decision|attention/i);
  });
});
