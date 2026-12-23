// The six native harness comment tools (design §5, §5.2a): dispatch to sidecar or Word/Excel by extension
// (the shared nativeFormatFor decision), every mutating `path` containment-checked like the IPC surface
// (symlink escape included), permissionSubject changing how decidePermission() routes, and a comment never
// list()-ed in this process still reachable by `{path, commentId}`.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  ReadFileCommentsTool,
  ReplyToCommentTool,
  ResolveCommentTool,
  ReopenCommentTool,
  AddCommentTool,
  MoveCommentTool,
} from '../src/main/harness/tools/doc-comments-tools';
import { parseToolArgs } from '../src/main/harness/tool-args';
import type { NativeTool } from '../src/main/harness/tools/types';
import type { ToolContext } from '../src/main/harness/tools/types';
import { decidePermission } from '../src/main/harness/permission-engine';
import { addComment, listComments } from '../src/main/doc-comments/doc-comments-store';
import type { CellSelector, CommentSelector, TextQuoteSelector } from '../src/shared/doc-comments-types';

const CELL_SELECTOR: CommentSelector = { kind: 'cell', selector: { type: 'CellSelector', cell: 'A1' } as CellSelector };
const TEXT_SELECTOR: CommentSelector = {
  kind: 'text',
  selector: { type: 'TextQuoteSelector', exact: 'hello', prefix: '', suffix: ' world', occurrence: 0 } as TextQuoteSelector,
};
const FIXTURES_DIR = path.join(__dirname, 'fixtures', 'doc-comments');

let root: string;

function makeCtx(cwd: string): ToolContext {
  return { sessionId: 'test', cwd, signal: new AbortController().signal, readRegistry: new Map(), todos: [] };
}

beforeEach(async () => {
  root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-doc-comments-tools-'));
});
afterEach(async () => {
  await fs.promises.rm(root, { recursive: true, force: true });
});

describe('per-tool execute against a plain-text sidecar target', () => {
  it('AddComment → ReadFileComments → ReplyToComment → ResolveComment → ReopenComment → MoveComment all round-trip', async () => {
    const ctx = makeCtx(root);

    const added = await AddCommentTool.execute({ path: 'docs/plan.md', selector: TEXT_SELECTOR, text: 'Can we cut this?' }, ctx);
    expect(added.isError).toBeFalsy();
    const idMatch = added.text.match(/id: (c-[0-9a-f-]+)\)/);
    expect(idMatch, added.text).toBeTruthy();
    const id = idMatch![1];

    const listed = await ReadFileCommentsTool.execute({ path: 'docs/plan.md' }, ctx);
    expect(listed.isError).toBeFalsy();
    expect(listed.text).toContain(id);
    expect(listed.text).toContain('Can we cut this?');
    expect(listed.text).toContain('open');

    const replied = await ReplyToCommentTool.execute({ path: 'docs/plan.md', commentId: id, text: 'Yes, done.' }, ctx);
    expect(replied).toEqual({ text: `Reply added to comment ${id} on docs/plan.md.` });

    const resolved = await ResolveCommentTool.execute({ path: 'docs/plan.md', commentId: id }, ctx);
    expect(resolved).toEqual({ text: `Comment ${id} on docs/plan.md marked resolved.` });

    const afterResolve = await ReadFileCommentsTool.execute({ path: 'docs/plan.md' }, ctx);
    expect(afterResolve.text).toContain('resolved');
    expect(afterResolve.text).toContain('assistant: Yes, done.');

    const reopened = await ReopenCommentTool.execute({ path: 'docs/plan.md', commentId: id }, ctx);
    expect(reopened).toEqual({ text: `Comment ${id} on docs/plan.md reopened.` });

    const moved = await MoveCommentTool.execute({ path: 'docs/plan.md', commentId: id, newSelector: CELL_SELECTOR }, ctx);
    expect(moved).toEqual({ text: `Comment ${id} on docs/plan.md repointed.` });
  });

  it('ReadFileComments reports "No comments" for a file with none, never an error', async () => {
    const ctx = makeCtx(root);
    const result = await ReadFileCommentsTool.execute({ path: 'docs/empty.md' }, ctx);
    expect(result).toEqual({ text: 'No comments on docs/empty.md.' });
  });

  it('a mutation against an id that does not exist refuses honestly, naming the tool', async () => {
    const ctx = makeCtx(root);
    const result = await ReplyToCommentTool.execute({ path: 'docs/plan.md', commentId: 'c-does-not-exist', text: 'x' }, ctx);
    expect(result.isError).toBe(true);
    expect(result.text).toBe('ReplyToComment failed: comment-not-found');
  });
});

describe('the comment id handed back as "id"', () => {
  // ReadFileComments answers each comment's id as "id", and models pass it back under that name.
  const cases: [NativeTool<any>, Record<string, unknown>][] = [
    [ReplyToCommentTool, { text: 'ok' }],
    [ResolveCommentTool, {}],
    [ReopenCommentTool, {}],
    [MoveCommentTool, { newSelector: CELL_SELECTOR }],
  ];
  it.each(cases)('%o accepts it as commentId', (tool, extra) => {
    for (const input of [{ path: 'a.md', id: 'c-1', ...extra }, JSON.stringify({ path: 'a.md', id: 'c-1', ...extra })]) {
      const parsed = parseToolArgs(tool, input);
      expect(parsed.success).toBe(true);
      expect(parsed.data).toEqual({ path: 'a.md', commentId: 'c-1', ...extra });
    }
  });

  it('still refuses a call naming two different comments', () => {
    expect(parseToolArgs(ResolveCommentTool, { path: 'a.md', commentId: 'c-1', id: 'c-2' }).success).toBe(false);
  });
});

describe('dispatch by extension — Word/Excel targets route through the native readers/writers', () => {
  it('AddComment/ReadFileComments on a .docx target mint a docx-shaped id and read it back', async () => {
    await fs.promises.mkdir(path.join(root, 'docs'), { recursive: true });
    await fs.promises.copyFile(path.join(FIXTURES_DIR, 'launch-brief.docx'), path.join(root, 'docs', 'launch-brief.docx'));
    const ctx = makeCtx(root);
    const textSelector: CommentSelector = {
      kind: 'text',
      selector: { type: 'TextQuoteSelector', exact: 'Marketing emails go out', prefix: '', suffix: '', occurrence: 0 },
    };
    const added = await AddCommentTool.execute({ path: 'docs/launch-brief.docx', selector: textSelector, text: 'assistant note' }, ctx);
    expect(added.isError).toBeFalsy();
    expect(added.text).toMatch(/id: w-/);

    const listed = await ReadFileCommentsTool.execute({ path: 'docs/launch-brief.docx' }, ctx);
    expect(listed.isError).toBeFalsy();
    expect(listed.text).toContain('assistant note');
  });

  it('AddComment/ReadFileComments on a .xlsx target mint an xlsx-shaped id and read it back', async () => {
    await fs.promises.mkdir(path.join(root, 'reports'), { recursive: true });
    await fs.promises.copyFile(path.join(FIXTURES_DIR, 'q3-sales-by-rep.xlsx'), path.join(root, 'reports', 'q3.xlsx'));
    const ctx = makeCtx(root);
    const cellSelector: CommentSelector = { kind: 'cell', selector: { type: 'CellSelector', cell: 'A1', sheet: 'Q3' } as CellSelector };
    const added = await AddCommentTool.execute({ path: 'reports/q3.xlsx', selector: cellSelector, text: 'assistant note' }, ctx);
    expect(added.isError).toBeFalsy();
    // The id scheme embeds a GUID: `xt-{sheetId}-{cell}-{GUID}`.
    expect(added.text).toMatch(/id: xt-/);

    const listed = await ReadFileCommentsTool.execute({ path: 'reports/q3.xlsx' }, ctx);
    expect(listed.isError).toBeFalsy();
    expect(listed.text).toContain('assistant note');
  });

  // MoveComment on xlsx mints a fresh id; echoing the old one would make follow-up calls pay for a
  // full-workbook fallback scan.
  it('MoveComment on a .xlsx target states the fresh id in its success text (F1 fix)', async () => {
    await fs.promises.mkdir(path.join(root, 'reports'), { recursive: true });
    await fs.promises.copyFile(path.join(FIXTURES_DIR, 'q3-sales-by-rep.xlsx'), path.join(root, 'reports', 'q3-move.xlsx'));
    const ctx = makeCtx(root);
    const cellSelector: CommentSelector = { kind: 'cell', selector: { type: 'CellSelector', cell: 'A1', sheet: 'Q3' } as CellSelector };
    const added = await AddCommentTool.execute({ path: 'reports/q3-move.xlsx', selector: cellSelector, text: 'assistant note' }, ctx);
    expect(added.isError).toBeFalsy();
    const oldId = added.text.match(/id: (xt-[^)]+)\)/)![1];

    // D10, not one of the fixture's legacy Notes (B2/B18/B19/B20): a move onto a Note cell refuses.
    const newSelector: CommentSelector = { kind: 'cell', selector: { type: 'CellSelector', cell: 'D10', sheet: 'Q3' } as CellSelector };
    const moved = await MoveCommentTool.execute({ path: 'reports/q3-move.xlsx', commentId: oldId, newSelector }, ctx);
    expect(moved.isError).toBeFalsy();
    const newIdMatch = moved.text.match(/repointed \(new id: (xt-[^)]+)\)\.$/);
    expect(newIdMatch, moved.text).toBeTruthy();
    const newId = newIdMatch![1];
    // The whole point of the fix: the returned id changed, and it's stated
    // in the text a follow-up tool call can read.
    expect(newId).not.toBe(oldId);
    expect(moved.text).toBe(`Comment ${oldId} on reports/q3-move.xlsx repointed (new id: ${newId}).`);

    // The fresh id resolves directly; the old one still works by the fallback scan.
    const resolved = await ResolveCommentTool.execute({ path: 'reports/q3-move.xlsx', commentId: newId }, ctx);
    expect(resolved).toEqual({ text: `Comment ${newId} on reports/q3-move.xlsx marked resolved.` });
  });
});

describe('path containment refusal at the tool-argument surface', () => {
  const evil = '../../../../../../etc/passwd';

  it('AddComment refuses a ../../etc/passwd-shaped path', async () => {
    const ctx = makeCtx(root);
    const r = await AddCommentTool.execute({ path: evil, selector: CELL_SELECTOR, text: 'x' }, ctx);
    expect(r.isError).toBe(true);
    expect(r.text).toBe('AddComment failed: path-outside-project');
  });

  it('ReplyToComment/ResolveComment/ReopenComment/MoveComment all refuse the same shaped path', async () => {
    const ctx = makeCtx(root);
    await expect(ReplyToCommentTool.execute({ path: evil, commentId: 'c-x', text: 'x' }, ctx))
      .resolves.toEqual({ text: 'ReplyToComment failed: path-outside-project', isError: true });
    await expect(ResolveCommentTool.execute({ path: evil, commentId: 'c-x' }, ctx))
      .resolves.toEqual({ text: 'ResolveComment failed: path-outside-project', isError: true });
    await expect(ReopenCommentTool.execute({ path: evil, commentId: 'c-x' }, ctx))
      .resolves.toEqual({ text: 'ReopenComment failed: path-outside-project', isError: true });
    await expect(MoveCommentTool.execute({ path: evil, commentId: 'c-x', newSelector: CELL_SELECTOR }, ctx))
      .resolves.toEqual({ text: 'MoveComment failed: path-outside-project', isError: true });
  });

  it('ReadFileComments also refuses the same shaped path (a read, but still model-controlled input)', async () => {
    const ctx = makeCtx(root);
    const r = await ReadFileCommentsTool.execute({ path: evil }, ctx);
    expect(r).toEqual({ text: 'ReadFileComments failed: path-outside-project', isError: true });
  });

  // harness-session.ts asks before an outside path reaches execute(); its comments then live in the
  // per-machine store keyed by real location.
  it('an absolute path outside the project keeps its comments in the loose-file store, not the project', async () => {
    const outside = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-doc-comments-tools-outside-'));
    try {
      const ctx = makeCtx(root);
      const file = path.join(outside, 'x.md');
      const r = await AddCommentTool.execute({ path: file, selector: TEXT_SELECTOR, text: 'outside note' }, ctx);
      expect(r.isError).toBeFalsy();
      expect(fs.existsSync(path.join(root, '.youcoded'))).toBe(false);
      const fromStore = await listComments({ path: file });
      expect(fromStore.ok && fromStore.comments.map((c) => c.text)).toEqual(['outside note']);
      expect((await ReadFileCommentsTool.execute({ path: file }, ctx)).text).toContain('outside note');
    } finally {
      await fs.promises.rm(outside, { recursive: true, force: true });
    }
  });

  it('a Word file outside the project gets its comment inside that file, nothing under the project', async () => {
    const outside = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-doc-comments-tools-outside-'));
    try {
      const ctx = makeCtx(root);
      const file = path.join(outside, 'brief.docx');
      await fs.promises.copyFile(path.join(FIXTURES_DIR, 'launch-brief.docx'), file);
      const selector: CommentSelector = { kind: 'text', selector: { type: 'TextQuoteSelector', exact: 'Marketing emails go out', prefix: '', suffix: '', occurrence: 0 } };
      const r = await AddCommentTool.execute({ path: file, selector, text: 'outside word note' }, ctx);
      expect(r.isError).toBeFalsy();
      expect(fs.existsSync(path.join(root, '.youcoded'))).toBe(false);
      expect((await ReadFileCommentsTool.execute({ path: file }, ctx)).text).toContain('outside word note');
    } finally {
      await fs.promises.rm(outside, { recursive: true, force: true });
    }
  });

  it('a symlink inside the project pointing OUTSIDE it is refused on every mutation tool (realpath, not string containment)', async () => {
    const secret = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'ycd-doc-comments-tools-secret-'));
    const secretFile = path.join(secret, 'x.md');
    await fs.promises.writeFile(secretFile, 'do not comment on me');
    const link = path.join(root, 'escape.md');
    try {
      await fs.promises.symlink(secretFile, link);
    } catch {
      return; // no symlink rights on this platform — skip, same precedent as doc-comments-store.test.ts
    }
    try {
      const ctx = makeCtx(root);
      await expect(AddCommentTool.execute({ path: 'escape.md', selector: CELL_SELECTOR, text: 'x' }, ctx))
        .resolves.toEqual({ text: 'AddComment failed: path-outside-project', isError: true });
      await expect(ReplyToCommentTool.execute({ path: 'escape.md', commentId: 'c-x', text: 'x' }, ctx))
        .resolves.toEqual({ text: 'ReplyToComment failed: path-outside-project', isError: true });
      await expect(ResolveCommentTool.execute({ path: 'escape.md', commentId: 'c-x' }, ctx))
        .resolves.toEqual({ text: 'ResolveComment failed: path-outside-project', isError: true });
      await expect(ReopenCommentTool.execute({ path: 'escape.md', commentId: 'c-x' }, ctx))
        .resolves.toEqual({ text: 'ReopenComment failed: path-outside-project', isError: true });
      await expect(MoveCommentTool.execute({ path: 'escape.md', commentId: 'c-x', newSelector: CELL_SELECTOR }, ctx))
        .resolves.toEqual({ text: 'MoveComment failed: path-outside-project', isError: true });
    } finally {
      await fs.promises.rm(secret, { recursive: true, force: true });
    }
  });
});

describe('permission gate: a Word/Excel-targeted mutation is subject-matched by path, a plain-text one is not', () => {
  it('a Word/Excel target uses the real path as its permission subject; a plain-text target has none', () => {
    const docxPath = path.join(root, 'docs', 'brief.docx');
    const xlsxPath = path.join(root, 'reports', 'q3.xlsx');
    const mdPath = path.join(root, 'docs', 'plan.md');

    for (const tool of [ReplyToCommentTool, ResolveCommentTool, ReopenCommentTool, MoveCommentTool]) {
      expect(tool.permissionSubject({ path: docxPath, commentId: 'w-1', text: 'x', newSelector: CELL_SELECTOR } as any)).toBe(docxPath);
      expect(tool.permissionSubject({ path: xlsxPath, commentId: 'x-1', text: 'x', newSelector: CELL_SELECTOR } as any)).toBe(xlsxPath);
      expect(tool.permissionSubject({ path: mdPath, commentId: 'c-1', text: 'x', newSelector: CELL_SELECTOR } as any)).toBeUndefined();
    }
    expect(AddCommentTool.permissionSubject({ path: docxPath, selector: CELL_SELECTOR, text: 'x' } as any)).toBe(docxPath);
    expect(AddCommentTool.permissionSubject({ path: mdPath, selector: CELL_SELECTOR, text: 'x' } as any)).toBeUndefined();

    // ReadFileComments is a read — never gated, in either case.
    expect(ReadFileCommentsTool.permissionSubject({ path: docxPath } as any)).toBeUndefined();
    expect(ReadFileCommentsTool.permissionSubject({ path: mdPath } as any)).toBeUndefined();
  });

  it('that subject actually changes how decidePermission() routes the call: a rule keyed on the .docx path binds a Word-targeted mutation but not a plain-text one', () => {
    const docxPath = path.join(root, 'docs', 'brief.docx');
    const mdPath = path.join(root, 'docs', 'plan.md');
    const layers = {
      presetRules: [{ tool: 'ReplyToComment', pattern: docxPath, action: 'deny' as const }],
      modeRules: [],
      denyList: [],
      rememberedRules: [],
    };

    const docxSubject = ReplyToCommentTool.permissionSubject({ path: docxPath, commentId: 'w-1', text: 'x' } as any);
    expect(decidePermission('ReplyToComment', docxSubject, layers)).toEqual({ action: 'deny', denyListed: false });

    // The docx-path rule must not reach a plain-text target: its subject is undefined and the default is 'ask'.
    const mdSubject = ReplyToCommentTool.permissionSubject({ path: mdPath, commentId: 'c-1', text: 'x' } as any);
    expect(mdSubject).toBeUndefined();
    expect(decidePermission('ReplyToComment', mdSubject, layers)).toEqual({ action: 'ask', denyListed: false });
  });

  // permissionSubject and execute() share nativeFormatFor, so the trailing-dot path is still a Word file.
  describe('a trailing dot/space (Windows filename normalization) is still gated as Word/Excel', () => {
    const realPlatform = process.platform;
    afterEach(() => { Object.defineProperty(process, 'platform', { value: realPlatform }); });

    it('on win32, the permission subject for a "brief.docx." path is still the real path (gated), not undefined', () => {
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const trailingDotPath = path.join(root, 'docs', 'brief.docx.');
      expect(ReplyToCommentTool.permissionSubject({ path: trailingDotPath, commentId: 'w-1', text: 'x' } as any))
        .toBe(trailingDotPath);
    });
  });

  // Both sides follow a symlink before deciding format, for ABSOLUTE paths only: permissionSubject has no cwd.
  describe('a .txt symlink pointing at a real .docx (absolute path)', () => {
    it('permissionSubject returns the REAL resolved path, and execute() writes into the real document, not the sidecar', async () => {
      await fs.promises.mkdir(path.join(root, 'docs'), { recursive: true });
      const realDocx = path.join(root, 'docs', 'launch-brief.docx');
      await fs.promises.copyFile(path.join(FIXTURES_DIR, 'launch-brief.docx'), realDocx);
      const link = path.join(root, 'docs', 'notes.txt');
      try {
        await fs.promises.symlink(realDocx, link);
      } catch {
        return; // no symlink rights on this platform — skip, same precedent as above
      }
      const ctx = makeCtx(root);
      const textSelector: CommentSelector = {
        kind: 'text',
        selector: { type: 'TextQuoteSelector', exact: 'Marketing emails go out', prefix: '', suffix: '', occurrence: 0 },
      };

      // The subject is the file's REAL path (so a `*.docx` permission-rule
      // pattern, shared/permission-types.ts, still matches it) — never the
      // disguised name the caller used, and never `undefined`.
      const subject = AddCommentTool.permissionSubject({ path: link, selector: textSelector, text: 'x' } as any);
      expect(subject).toBe(await fs.promises.realpath(realDocx));

      // execute() dispatches the SAME way — a docx-shaped id (w-N) proves it
      // landed in the native writer, not the sidecar (which would mint a
      // c-<uuid> instead).
      const added = await AddCommentTool.execute({ path: link, selector: textSelector, text: 'via disguised symlink' }, ctx);
      expect(added.isError).toBeFalsy();
      expect(added.text).toMatch(/id: w-/);

      // Reading back through the disguised name still finds it (both sides
      // of this dispatch agree), proving it's the real document, not a
      // same-named coincidence.
      const listed = await ReadFileCommentsTool.execute({ path: link }, ctx);
      expect(listed.text).toContain('via disguised symlink');
    });

    // permissionSubject(args) takes no ctx/cwd (types.ts), so it has only the string to go on.
    it('a workspace-relative path is judged on its own string — permissionSubject has no cwd to resolve it against', () => {
      expect(AddCommentTool.permissionSubject({ path: 'docs/notes.txt', selector: CELL_SELECTOR, text: 'x' } as any)).toBeUndefined();
    });
  });
});

describe('a comment never list()-ed in THIS process is still reachable by {path, commentId, ...} alone', () => {
  it('reply/resolve/reopen/move all succeed against a cold id — no warm per-process cache', async () => {
    const seeded = await addComment({ path: 'docs/cold.md', projectRoot: root, selector: CELL_SELECTOR, text: 'seed', author: 'user' });
    expect(seeded.ok).toBe(true);
    if (!seeded.ok) return;
    const ctx = makeCtx(root);
    const id = seeded.id;

    await expect(ReplyToCommentTool.execute({ path: 'docs/cold.md', commentId: id, text: 'hi' }, ctx))
      .resolves.toEqual({ text: `Reply added to comment ${id} on docs/cold.md.` });
    await expect(ResolveCommentTool.execute({ path: 'docs/cold.md', commentId: id }, ctx))
      .resolves.toEqual({ text: `Comment ${id} on docs/cold.md marked resolved.` });
    await expect(ReopenCommentTool.execute({ path: 'docs/cold.md', commentId: id }, ctx))
      .resolves.toEqual({ text: `Comment ${id} on docs/cold.md reopened.` });
    await expect(MoveCommentTool.execute({ path: 'docs/cold.md', commentId: id, newSelector: CELL_SELECTOR }, ctx))
      .resolves.toEqual({ text: `Comment ${id} on docs/cold.md repointed.` });
  });
});

describe('AddComment description text', () => {
  it('carries the exact "sparingly" wording verbatim (R4 — this drifting is how R4 quietly regresses)', () => {
    expect(AddCommentTool.description).toBe(
      "Leave a comment on this file — sparingly. Use this only for something that clearly needs the user's "
      + "attention or a decision from them, never to narrate what you just did or are about to do. If you're "
      + "explaining your own edit, say so in your reply to them instead; if nothing needs their decision, don't "
      + 'add a comment at all.',
    );
  });
});
