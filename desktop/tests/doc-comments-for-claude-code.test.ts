// The six document-comment tools attached to a Claude Code chat: the deployed server started from
// its config and spoken to over real JSON-RPC, against the real comment store the app itself uses
// (plain files), and against a stand-in for the app answering the Word/Excel request queue.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startFromConfig, stopAllMcp } from './helpers/mcp-stdio';
import {
  deployClaudeCodeDocCommentsMcp, DOC_COMMENTS_SERVER_JS, DOC_COMMENTS_MCP_DIR, __resetDocCommentsMcpSweepForTest,
} from '../src/main/claude-code-doc-comments-mcp';
import {
  DOC_COMMENTS_MCP_SERVER_PREFIX, YOUCODED_PROJECT_ROOT_ENV, YOUCODED_MCP_TOKEN_ENV,
  DOC_COMMENTS_MCP_POLL_TIMEOUT_ENV, docCommentsMcpMutatorTools,
} from '../src/shared/doc-comments-mcp';
import * as text from '../src/shared/doc-comments-tool-text';
import { addComment, listComments, replyToComment, deleteReply } from '../src/main/doc-comments/doc-comments-store';
import type { CommentSelector } from '../src/shared/doc-comments-types';

const SELECTOR: CommentSelector = { kind: 'text', selector: { type: 'TextQuoteSelector', exact: 'hello', prefix: '', suffix: ' world', occurrence: 0 } };
const CELL: CommentSelector = { kind: 'cell', selector: { type: 'CellSelector', cell: 'B2' } };

let root: string;
let deployBase: string;
const extras: string[] = [];
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-doc-comments-'));
  deployBase = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-doc-comments-deploy-'));
  __resetDocCommentsMcpSweepForTest();
});
afterEach(() => {
  stopAllMcp();
  for (const d of [root, deployBase, ...extras.splice(0)]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 });
});
const outsideDir = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-doc-comments-outside-')); extras.push(d); return d; };

function deploy(base = deployBase) { return deployClaudeCodeDocCommentsMcp(base, process.execPath, root); }
function start(extraEnv: Record<string, string> = {}) {
  const dep = deploy();
  const client = startFromConfig(dep.configPath, dep.serverId, extraEnv);
  const tool = async (name: string, args: unknown, timeoutMs?: number) => {
    const r = await client.callTool(name, args, timeoutMs);
    return { isError: r.result.isError as boolean, text: r.result.content[0].text as string };
  };
  return { dep, client, tool };
}
/** The Word/Excel queue's folder, and the one request file a script has written into it. */
const pendingDir = () => path.join(root, '.youcoded', 'comments', '.pending');
async function waitForRequest() {
  // WHY waitFor: a spawned script can take over a second to start under load.
  const file = await vi.waitFor(() => {
    const files = fs.existsSync(pendingDir()) ? fs.readdirSync(pendingDir()).filter((f) => f.endsWith('.json') && !f.endsWith('.result.json')) : [];
    if (!files.length) throw new Error('no request yet');
    return path.join(pendingDir(), files[0]);
  }, { timeout: 7000, interval: 20 });
  return { file, request: JSON.parse(fs.readFileSync(file, 'utf8')) };
}
const resultFile = (file: string) => path.join(pendingDir(), `${path.basename(file, '.json')}.result.json`);
const symlinkOrSkip = async (target: string, link: string) => fs.promises.symlink(target, link).then(() => true, () => false);

describe('attaching the comment tools to a chat', () => {
  it('writes a valid server and a private config whose secret and project root match what the app is told', () => {
    const dep = deploy();
    expect(() => execFileSync(process.execPath, ['--check', dep.serverPath])).not.toThrow();
    // A leftover placeholder would mean a description or env name never got substituted in.
    expect(DOC_COMMENTS_SERVER_JS).not.toMatch(/__[A-Z_]+__/);
    expect(dep.serverPath.startsWith(path.join(deployBase, DOC_COMMENTS_MCP_DIR))).toBe(true);
    // A fresh unguessable config key, never a fixed public name a repository could pre-declare.
    expect(dep.serverId.startsWith(`${DOC_COMMENTS_MCP_SERVER_PREFIX}-`)).toBe(true);
    const cfg = JSON.parse(fs.readFileSync(dep.configPath, 'utf8'));
    expect(Object.keys(cfg.mcpServers)).toEqual([dep.serverId]);
    expect(cfg.mcpServers[dep.serverId].env[YOUCODED_PROJECT_ROOT_ENV]).toBe(root);
    expect(dep.token.length).toBeGreaterThan(16);
    expect(cfg.mcpServers[dep.serverId].env[YOUCODED_MCP_TOKEN_ENV]).toBe(dep.token);
    // Nothing is pre-approved: a pre-approved read could never ask before reaching an outside file.
    expect(dep.allowedTools).toEqual([]);
    expect(path.dirname(dep.serverPath)).toBe(dep.deployDir);
    expect(path.dirname(dep.configPath)).toBe(dep.deployDir);
    // POSIX-only: Windows reports 0o666 for every file.
    if (process.platform !== 'win32') {
      expect(fs.statSync(dep.deployDir).mode & 0o077).toBe(0);
      expect(fs.statSync(dep.configPath).mode & 0o077).toBe(0);
    }
  });

  it('two chats never share files or secrets, and only a previous run\'s leftovers are swept', () => {
    const leftover = path.join(deployBase, DOC_COMMENTS_MCP_DIR, 'youcoded-doc-comments-oldstale');
    fs.mkdirSync(leftover, { recursive: true });
    const first = deploy();
    const second = deploy();
    expect(fs.existsSync(leftover)).toBe(false);
    // The second deployment must not sweep the first, which is still in use.
    expect(fs.existsSync(first.deployDir) && fs.existsSync(second.deployDir)).toBe(true);
    for (const key of ['serverId', 'token', 'serverPath', 'configPath'] as const) expect(second[key]).not.toBe(first[key]);
    expect(Object.keys(JSON.parse(fs.readFileSync(first.configPath, 'utf8')).mcpServers)).toEqual([first.serverId]);
  });

  it('lists six tools with the shared descriptions, each mutation naming the file it acts on', async () => {
    const { client } = start();
    const tools: any[] = (await client.request('tools/list')).result.tools;
    const description: Record<string, string> = {
      ReadFileComments: text.READ_FILE_COMMENTS_DESCRIPTION, ReplyToComment: text.REPLY_TO_COMMENT_DESCRIPTION,
      ResolveComment: text.RESOLVE_COMMENT_DESCRIPTION, ReopenComment: text.REOPEN_COMMENT_DESCRIPTION,
      AddComment: text.ADD_COMMENT_DESCRIPTION, MoveComment: text.MOVE_COMMENT_DESCRIPTION,
    };
    expect(tools.map((t) => t.name).sort()).toEqual(Object.keys(description).sort());
    for (const t of tools) expect(t.description).toBe(description[t.name]);
    // A bare comment id is not enough: every mutation must say which file.
    for (const name of ['ReplyToComment', 'ResolveComment', 'ReopenComment', 'MoveComment']) {
      expect(tools.find((t) => t.name === name).inputSchema.required).toContain('path');
    }
    expect(tools.find((t) => t.name === 'AddComment').inputSchema.required).toEqual(['path', 'selector', 'text']);
    // The five mutators are exactly what the app auto-approves for plain files; the read is never among them.
    const id = 'youcoded-doc-comments-deadbeef';
    expect(docCommentsMcpMutatorTools(id)).toEqual(['ReplyToComment', 'ResolveComment', 'ReopenComment', 'AddComment', 'MoveComment'].map((n) => `mcp__${id}__${n}`));
  });
});

describe('commenting on a plain text file', () => {
  it('add, read, reply, resolve, reopen and move all land in the file the app reads', async () => {
    const { tool } = start();
    const added = await tool('AddComment', { path: 'notes.md', selector: SELECTOR, text: 'please clarify' });
    expect(added.isError).toBe(false);
    const commentId = /id: (c-[0-9a-f-]+)/.exec(added.text)![1];
    const read = await tool('ReadFileComments', { path: 'notes.md' });
    expect(read.text).toContain(commentId);
    expect(read.text).toContain('please clarify');
    const sidecarOf = () => JSON.parse(fs.readFileSync(path.join(root, '.youcoded', 'comments', 'notes.md.json'), 'utf8')).comments;
    const resolvedAfter: boolean[] = [];
    for (const [name, extra] of [['ReplyToComment', { text: 'done' }], ['ResolveComment', {}], ['ReopenComment', {}], ['MoveComment', { newSelector: CELL }]] as const) {
      expect((await tool(name, { path: 'notes.md', commentId, ...extra })).isError).toBe(false);
      resolvedAfter.push(sidecarOf()[0].resolved);
    }
    // Resolving really marks it resolved; reopening really clears it.
    expect(resolvedAfter).toEqual([false, true, false, false]);
    expect(sidecarOf()).toHaveLength(1);
    const c = sidecarOf()[0];
    expect(c.author).toBe('assistant');
    expect(c.replies).toHaveLength(1);
    expect(c.history.map((h: { action: string }) => h.action)).toEqual(['resolved', 'reopened']);
    expect(c.selector).toEqual(CELL);
  });

  it('works on comments the app wrote (cold script), and the app sees what the assistant wrote', async () => {
    const seeded = await addComment({ path: 'shared.md', projectRoot: root, selector: SELECTOR, text: 'native wrote this', author: 'user' });
    if (!seeded.ok) throw new Error('setup');
    const { tool } = start();
    expect((await tool('ReadFileComments', { path: 'shared.md' })).text).toContain('native wrote this');
    expect((await tool('ReplyToComment', { path: 'shared.md', commentId: seeded.id, text: 'MCP script replied' })).isError).toBe(false);
    const back = await listComments({ path: 'shared.md', projectRoot: root });
    expect(back.ok && back.comments[0].replies.map((r) => r.text)).toContain('MCP script replied');
  });

  it('a reply after a middle reply was deleted gets an unused id', async () => {
    const seeded = await addComment({ path: 'ids.md', projectRoot: root, selector: SELECTOR, text: 'root', author: 'user' });
    if (!seeded.ok) throw new Error('setup');
    const ids: string[] = [];
    for (const t of ['one', 'two', 'three']) {
      const r = await replyToComment({ path: 'ids.md', projectRoot: root, id: seeded.id, text: t, author: 'user' });
      if (!r.ok) throw new Error('setup');
      ids.push(r.reply.id);
    }
    await deleteReply({ path: 'ids.md', projectRoot: root, id: seeded.id, replyId: ids[1] });
    const { tool } = start();
    expect((await tool('ReplyToComment', { path: 'ids.md', commentId: seeded.id, text: 'from the assistant' })).isError).toBe(false);
    const listed = await listComments({ path: 'ids.md', projectRoot: root });
    const replyIds = listed.ok ? listed.comments[0].replies.map((r) => r.id) : [];
    expect(replyIds).toHaveLength(3);
    expect(new Set(replyIds).size).toBe(3);
  });

  it('missing fields and unknown comment ids fail honestly, each saying which', async () => {
    const { tool } = start();
    const missing = await tool('ReplyToComment', { path: 'notes.md' });
    // The text of a reply is required too, even when the file and comment are named.
    const real = /id: (c-[0-9a-f-]+)/.exec((await tool('AddComment', { path: 'notes.md', selector: SELECTOR, text: 'a comment' })).text)![1];
    expect((await tool('ReplyToComment', { path: 'notes.md', commentId: real })).isError).toBe(true);
    const unknown = await tool('ResolveComment', { path: 'notes.md', commentId: 'c-does-not-exist' });
    expect(missing.isError && unknown.isError).toBe(true);
    expect(missing.text).toMatch(/required/);
    expect(unknown.text).toMatch(/comment-not-found/);
  });

  it('takes `id`, the name ReadFileComments answers with, for `commentId`', async () => {
    const seeded = await addComment({ path: 'notes.md', projectRoot: root, selector: SELECTOR, text: 'seed', author: 'user' });
    if (!seeded.ok) throw new Error('seed failed');
    const { tool } = start();
    expect((await tool('ReplyToComment', { path: 'notes.md', id: seeded.id, text: 'done' })).isError).toBe(false);
  });

  it('two scripts racing on one comment, or on a brand-new file, lose nothing', async () => {
    const seeded = await addComment({ path: 'race.md', projectRoot: root, selector: SELECTOR, text: 'race target', author: 'user' });
    if (!seeded.ok) throw new Error('setup');
    const a = start();
    const b = start();
    const N = 8;
    const replies = await Promise.all(Array.from({ length: N }, (_, i) => (i % 2 ? a : b).tool('ReplyToComment', { path: 'race.md', commentId: seeded.id, text: `reply-${i}` })));
    expect(replies.every((r) => !r.isError)).toBe(true);
    const final = await listComments({ path: 'race.md', projectRoot: root });
    expect(final.ok && final.comments[0].replies.map((r) => r.text).sort()).toEqual(Array.from({ length: N }, (_, i) => `reply-${i}`).sort());

    const adds = await Promise.all([a.tool('AddComment', { path: 'new-folder/brand-new.md', selector: SELECTOR, text: 'from A' }), b.tool('AddComment', { path: 'new-folder/brand-new.md', selector: SELECTOR, text: 'from B' })]);
    expect(adds.every((r) => !r.isError)).toBe(true);
    const fresh = await listComments({ path: 'new-folder/brand-new.md', projectRoot: root });
    expect(fresh.ok && fresh.comments).toHaveLength(2);
  }, 20000);
});

describe('which files the assistant may comment on', () => {
  it.each(['AddComment', 'ReplyToComment', 'ResolveComment', 'ReopenComment', 'MoveComment', 'ReadFileComments'])('%s refuses a path that climbs out of the project', async (name) => {
    const { tool } = start();
    const r = await tool(name, { path: '../../etc/passwd', commentId: 'c-x', text: 'x', selector: SELECTOR, newSelector: CELL });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/path-outside-project/);
  });

  it('keeps comments on an absolute file outside the project in the app\'s loose-file store, nothing under the project', async () => {
    const outside = outsideDir();
    const file = path.join(outside, 'notes.md');
    fs.writeFileSync(file, 'x');
    const { tool } = start();
    expect((await tool('AddComment', { path: file, selector: SELECTOR, text: 'outside comment' })).isError).toBe(false);
    const listed = await listComments({ path: file });
    expect(listed.ok && listed.comments.map((c) => c.text)).toEqual(['outside comment']);
    expect(fs.existsSync(path.join(root, '.youcoded'))).toBe(false);
    expect((await tool('ReadFileComments', { path: file })).text).toContain('outside comment');
  });

  it('sends an outside Word file through this chat\'s own queue, naming the outside file', async () => {
    const file = path.join(outsideDir(), 'report.docx');
    fs.writeFileSync(file, 'stands in for a Word file');
    const { tool } = start({ [DOC_COMMENTS_MCP_POLL_TIMEOUT_ENV]: '5000' });
    const call = tool('ReadFileComments', { path: file }, 8000);
    const { file: reqFile, request } = await waitForRequest();
    expect(request).toMatchObject({ kind: 'list', format: 'docx', path: file });
    fs.writeFileSync(resultFile(reqFile), JSON.stringify({ ok: true, comments: [] }));
    expect((await call).isError).toBe(false);
  }, 15000);

  // WHY: the app decides "show the outside-file card" from the path as written, so a link inside the
  // project that leads out must be refused, whether named by its short or its full path.
  it.each(['secret.md', 'secret.docx'])('a link inside the project to an outside %s is refused, by either name', async (name) => {
    const secret = path.join(outsideDir(), name);
    fs.writeFileSync(secret, 'do not comment on me');
    const link = path.join(root, `linked-${name}`);
    if (!(await symlinkOrSkip(secret, link))) return; // no symlink rights on this platform
    const { tool } = start();
    for (const p of [`linked-${name}`, link]) {
      const r = await tool('ReadFileComments', { path: p });
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/path-outside-project/);
    }
    expect((await tool('AddComment', { path: `linked-${name}`, selector: SELECTOR, text: 'x' })).text).toMatch(/path-outside-project/);
    expect(fs.existsSync(pendingDir())).toBe(false);
  });
});

describe('commenting on Word and Excel files, which only the app can edit', () => {
  it('sends each request with its path, format, operation fields and this chat\'s secret; a .txt link to a .docx counts as Word', async () => {
    fs.writeFileSync(path.join(root, 'report.docx'), 'not a real docx');
    // WHY: the format used to come from the name as typed, so this link was treated as plain text.
    const linked = await symlinkOrSkip(path.join(root, 'report.docx'), path.join(root, 'notes.txt'));
    const { dep, tool } = start({ [DOC_COMMENTS_MCP_POLL_TIMEOUT_ENV]: '5000' });
    for (const name of linked ? ['report.docx', 'notes.txt'] : ['report.docx']) {
      const call = tool('AddComment', { path: name, selector: SELECTOR, text: 'a comment' }, 8000);
      const { file, request } = await waitForRequest();
      expect(request).toMatchObject({ kind: 'add', format: 'docx', path: name, selector: SELECTOR, text: 'a comment', author: 'assistant', token: dep.token });
      expect(request.projectRoot).toBe(await fs.promises.realpath(root));
      fs.renameSync(file, `${file}.claimed`);
      fs.writeFileSync(resultFile(file), JSON.stringify({ ok: true, id: 'w-9' }));
      expect((await call).isError).toBe(false);
      fs.rmSync(`${file}.claimed`);
    }
  }, 15000);

  it('when nothing answers, gives up honestly and withdraws the request so a slow app cannot apply it later', async () => {
    fs.writeFileSync(path.join(root, 'report.docx'), 'not a real docx');
    const { tool } = start({ [DOC_COMMENTS_MCP_POLL_TIMEOUT_ENV]: '300' });
    const r = await tool('ReadFileComments', { path: 'report.docx' }, 5000);
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/timed-out/);
    expect(r.text).toMatch(/nothing was changed/);
    expect(fs.readdirSync(pendingDir()).filter((f) => f.endsWith('.json'))).toEqual([]);
  });

  it('keeps waiting for a request the app already claimed, and relays a change the app queued for a not-yet-ready editor', async () => {
    const { tool } = start({ [DOC_COMMENTS_MCP_POLL_TIMEOUT_ENV]: '300' });
    const call = tool('ReplyToComment', { path: 'report.docx', commentId: 'w-1', text: 'a reply' }, 8000);
    const { file } = await waitForRequest();
    // Stand in for the app: claim it (the real queue renames before applying), then answer only
    // AFTER the script's 300ms bound has passed. This pause is the thing under test.
    fs.renameSync(file, `${file}.claimed`);
    await new Promise((r) => setTimeout(r, 700));
    fs.writeFileSync(resultFile(file), JSON.stringify({ ok: true, reply: { id: 'w-1-r2', author: 'assistant', text: 'a reply', createdAt: Date.now() } }));
    const done = await call;
    expect(done.isError).toBe(false);
    expect(done.text).toContain('w-1-r2');

    const queued = tool('ResolveComment', { path: 'report.docx', commentId: 'w-1' }, 8000);
    const second = await vi.waitFor(() => {
      const f = fs.readdirSync(pendingDir()).find((n) => n.endsWith('.json') && !n.endsWith('.result.json'));
      if (!f) throw new Error('no request yet');
      return path.join(pendingDir(), f);
    }, { timeout: 7000, interval: 20 });
    fs.renameSync(second, `${second}.claimed`);
    fs.writeFileSync(resultFile(second), JSON.stringify({ ok: true, queued: true }));
    const q = await queued;
    expect(q.isError).toBe(false);
    // Said as a success that is waiting, not as a failure and not as done.
    expect(q.text).toMatch(/queued/);
    expect(q.text).not.toMatch(/marked resolved/);
  }, 15000);
});
