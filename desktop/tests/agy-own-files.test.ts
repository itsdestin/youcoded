// Antigravity reads its own tool descriptions and keeps its screenshots in its own data folder. Those are not the person's files.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { ownFilesOf } from '../src/main/agy/own-files';
import { buildToolGroupHeadline } from '../src/renderer/utils/tool-group-summary';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import { Chat, S, call, played } from './helpers/agy-chat';

const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yc-agy-own-')));
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
const OWN = '/home/user/.gemini/antigravity-cli/mcp/demo/send_link.json'; // the recordings' home
const read = (Path: string, toolCallId = 'c') => ({ toolCallId, name: 'read_file', kind: 'read', rawInput: { Path } });
const readsOf = (chat: Chat) => chat.events.flatMap((e) => (e.type === 'tool-use' && e.data.toolName === 'Read' ? [e.data.toolInput.file_path] : []));

describe('which files are its own', () => {
  const home = path.join(tmp, 'home'); const own = path.join(home, '.gemini', 'antigravity-cli'); const project = path.join(tmp, 'project');
  for (const dir of [path.join(own, 'mcp'), project]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(own, 'mcp', 'a.json'), '{}'); fs.writeFileSync(path.join(project, 'notes.md'), 'mine');
  const isOwn = ownFilesOf(project, home);

  it('those in its data folder, there or already gone', () => {
    expect(isOwn(path.join(own, 'mcp', 'a.json'))).toBe(true);
    expect(isOwn(path.join(own, 'brain', 'x', 'media_0.jpg'))).toBe(true);
  });

  it.each([
    ['one beside it', () => path.join(home, '.gemini', 'GEMINI.md')],
    ['a folder whose name only begins the same', () => path.join(home, '.gemini', 'antigravity-cli-notes', 'a.md')],
    ['a way out of it', () => `${own}/mcp/../../../../project/notes.md`],
    ['a project folder called the same', () => path.join(project, '.gemini', 'antigravity-cli', 'a.json')],
    ['one named through a `..`, even when it stays inside', () => `${own}/mcp/../mcp/a.json`],
    ['the folder itself', () => own],
    ['a path that is not whole', () => '.gemini/antigravity-cli/mcp/a.json'],
  ])('not %s', (_what, file) => { expect(isOwn(file())).toBe(false); });

  it.skipIf(process.platform === 'win32')('links are followed: one out of it is the person\'s file, one into it is not', () => {
    fs.symlinkSync(project, path.join(own, 'brain-link'));
    fs.symlinkSync(own, path.join(tmp, 'antigravity-cli-link'));
    expect(isOwn(path.join(own, 'brain-link', 'notes.md'))).toBe(false);
    expect(isOwn(path.join(tmp, 'antigravity-cli-link', 'mcp', 'a.json'))).toBe(true);
    // `link/../x` opens the file beside what the link leads to, not the one beside the link.
    expect(isOwn(`${own}/brain-link/../notes.md`)).toBe(false);
  });

  it('none, in a chat opened on a folder in there: those are the person\'s', () => {
    const mine = path.join(own, 'myproj');
    for (const folder of [mine, own]) {
      expect(ownFilesOf(folder, home)(path.join(mine, 'a.md'))).toBe(false);
      expect(ownFilesOf(folder, home)(path.join(own, 'mcp', 'a.json'))).toBe(false);
    }
    expect(ownFilesOf(home, home)(path.join(own, 'mcp', 'a.json'))).toBe(true); // opened on the home folder, they still are its own
  });

  it.skipIf(process.platform === 'win32')('the same when the chat\'s folder is a link into it', () => {
    fs.mkdirSync(path.join(own, 'linked'), { recursive: true });
    fs.symlinkSync(path.join(own, 'linked'), path.join(tmp, 'antigravity-cli-work'));
    expect(ownFilesOf(path.join(tmp, 'antigravity-cli-work'), home)(path.join(tmp, 'antigravity-cli-work', 'a.md'))).toBe(false);
  });
});

describe('in the chat', () => {
  it.each(['many-tools', 'mode-auto', 'mode-auto-mcp', 'sub-deny'] as const)('as recorded (%s), none is drawn, counted or listed as a file that was read', async (name) => {
    const chat = await played(name);
    expect(readsOf(chat).filter((p) => String(p).includes('.gemini'))).toEqual([]);
    const own = chat.named('Looked in its own files');
    expect(own.length).toBeGreaterThan(0);
    expect(buildToolGroupHeadline(own)).toBe('Looked in its own files');
  });

  it('a file of the person\'s read beside them is still the one the headline names', () => {
    const chat = new Chat();
    chat.tell({ ...read(OWN, '1'), status: 'completed' }); chat.tell({ ...read(OWN, '2'), status: 'completed' });
    chat.tell({ ...read('/w/notes.md', '3'), status: 'completed' });
    expect(readsOf(chat)).toEqual(['/w/notes.md']);
    expect(buildToolGroupHeadline(chat.cards())).toBe('Read a file and looked in its own files');
  });

  // Both pieces know this folder: one hides what Antigravity reads there, the other shows the picture it saved there for the person.
  it('a picture it made for the person is shown though it lies in there, also after a reopen; looking at it again is not a file read', () => {
    const picture = '/home/user/.gemini/antigravity-cli/brain/abc/red_circle.png';
    const chat = new Chat();
    chat.tell({ toolCallId: 'draw', name: 'generate_image', status: 'completed', rawInput: { Prompt: 'a red circle' }, content: [{ type: 'content', content: { type: 'text', text: `Generated image is saved at ${picture}.` } }] as never });
    chat.tell({ ...read(picture, 'look'), status: 'completed' });
    const fresh = chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: S });
    const reopened = chatReducer(fresh, { type: 'HISTORY_PAGE_LOADED', sessionId: S, events: chat.events, cursor: null, hasMore: false });
    for (const cards of [chat.cards(), [...reopened.get(S)!.toolCalls.values()]]) {
      expect(cards.filter((c) => c.toolName === 'SendUserFile').map((c) => [c.input, c.status])).toEqual([[{ files: [picture] }, 'complete']]);
      expect(cards.filter((c) => c.toolName === 'Read')).toEqual([]);
      expect(cards.some((c) => c.toolName === 'Looked in its own files')).toBe(true);
    }
  });

  it('asked about, it is an ordinary approval with the whole path', async () => {
    const card = await new Chat().ask(1, { sessionId: 's', toolCall: call(read(OWN)), options: [] });
    expect(card).toMatchObject({ toolName: 'Read', input: { file_path: OWN }, status: 'awaiting-approval' });
  });

  it('a sub-agent\'s is treated the same', () => {
    const CHILD = 'd70784cc-0000-4000-8000-000000000001';
    const chat = new Chat();
    chat.tell({ toolCallId: 'launch', name: 'invoke_subagent', kind: 'other', status: 'completed', rawInput: { Prompt: 'p', Role: 'R', TypeName: 'research' } });
    chat.subagents.report({ event: 'PostToolUse', root: 'R', conversation: 'R', call: { id: 'launch', name: 'invoke_subagent', args: {} }, result: `"conversationId": "${CHILD}"` });
    for (const [id, Path] of [['a', OWN], ['b', '/w/notes.md']]) chat.subagents.report({ event: 'PostToolUse', root: 'R', conversation: CHILD, call: { id, name: 'read_file', args: { Path } }, result: 'x' });
    expect(readsOf(chat)).toEqual(['/w/notes.md']);
  });
});
