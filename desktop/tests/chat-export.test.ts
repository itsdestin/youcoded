// "Save as document": the three engines' saved transcripts, read with the real pager, become your messages and the
// replies only; attached files are named; a history that cannot be read is never saved as if it were whole.
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const save = vi.hoisted(() => ({ dialog: vi.fn() }));
vi.mock('electron', () => ({
  app: { getPath: () => os.tmpdir() },
  dialog: { showSaveDialog: save.dialog },
  BrowserWindow: { fromWebContents: () => null },
}));

import { chatMarkdown, documentFileName, readWholeChat, type ChatExportSources } from '../src/main/chat-export';
import { readTranscriptPage } from '../src/main/transcript-page';
import { chatExportChannels } from '../src/main/ipc/chat-export';
import { bindSessionOps } from '../src/main/ipc/session';
import type { TranscriptEvent, TranscriptPageRequest } from '../src/shared/types';

let dir: string;
beforeAll(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-export-')); });
afterAll(() => { fs.rmSync(dir, { recursive: true, force: true }); });
afterEach(() => { bindSessionOps(null); save.dialog.mockReset(); });

const at = (i: number) => Date.UTC(2026, 2, 5, 12, 0, i);
const iso = (i: number) => new Date(at(i)).toISOString();

// Claude Code's own record: thinking, a tool call and its result sit between the message and the answer.
function claudeFile(turns: number): string {
  const lines: unknown[] = [];
  for (let i = 0; i < turns; i++) {
    lines.push({ type: 'user', uuid: `u${i}`, promptId: `p${i}`, isMeta: false, timestamp: iso(i), message: { role: 'user', content: `question ${i}` } });
    lines.push({ type: 'assistant', uuid: `t${i}`, timestamp: iso(i), message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'SECRET THINKING' }, { type: 'tool_use', id: `c${i}`, name: 'Bash', input: { command: 'SECRET COMMAND' } }] } });
    lines.push({ type: 'user', uuid: `r${i}`, timestamp: iso(i), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `c${i}`, content: 'SECRET OUTPUT' }] } });
    lines.push({ type: 'assistant', uuid: `a${i}`, timestamp: iso(i), message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: `answer ${i}` }] } });
  }
  const file = path.join(dir, `claude-${turns}.jsonl`);
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return file;
}

// YouCoded's own engine and Antigravity save one event per line after a header.
function eventFile(name: string, events: Array<[string, Record<string, unknown>]>): string {
  const file = path.join(dir, name);
  const lines = [{ v: 1, id: name }, ...events.map(([type, data], i) => ({ type, uuid: `${name}-${i}`, timestamp: at(i), sessionId: 's', data }))];
  fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return file;
}

function pagerFor(file: string, format: 'claude' | 'native', requests: TranscriptPageRequest[] = []): ChatExportSources {
  return {
    nativeHistory: async () => null,
    page: async (req) => {
      requests.push(req);
      return readTranscriptPage({ jsonlPath: file, sessionId: req.sessionId, endOffset: req.beforeCursor?.offset ?? null, format });
    },
    past: async () => ({ ok: false, error: 'no' }),
  };
}

const exported = async (sources: ChatExportSources, title = 'Trip plans') => chatMarkdown((await readWholeChat(sources, { sessionId: 's', title }))!, title)!;

describe('the document holds your messages and the replies, for every engine', () => {
  it('Claude Code: every page, oldest first, without thinking, commands or output', async () => {
    const requests: TranscriptPageRequest[] = [];
    const md = await exported(pagerFor(claudeFile(75), 'claude', requests));
    expect(requests.length).toBeGreaterThan(2);
    expect(requests[0].toEnd).toBe(true);
    expect(md.startsWith('# Trip plans\n\n')).toBe(true);
    expect(md).toContain('2026');
    expect(md).toContain('## You\n\nquestion 0\n\n## Your assistant\n\nanswer 0\n\n## You\n\nquestion 1');
    expect(md.indexOf('question 74')).toBeGreaterThan(md.indexOf('question 0\n'));
    expect(md.match(/^## You$/gm)).toHaveLength(75);
    expect(md).not.toContain('SECRET');
  });

  it("YouCoded's own engine: streamed parts join, retried parts and app notes are dropped, files are named", async () => {
    const file = eventFile('native.jsonl', [
      ['user-message', { text: '/home/me/private/photo of cat.png /home/me/notes.pdf look at these', attachments: ['/home/me/private/photo of cat.png', '/home/me/notes.pdf'] }],
      ['assistant-thinking', { text: 'SECRET THINKING', partId: 'r1' }],
      ['assistant-text', { text: 'first try', partId: 'p0' }],
      ['assistant-thinking', { dropPart: { partIds: ['p0'] } }],
      ['assistant-text', { text: 'A cat ', partId: 'p1' }],
      ['assistant-text', { text: 'on a wall.', partId: 'p1' }],
      ['tool-use', { toolUseId: 'c', toolName: 'Read', toolInput: { file_path: 'SECRET' } }],
      ['tool-result', { toolUseId: 'c', toolResult: 'SECRET OUTPUT', isError: false }],
      ['assistant-text', { text: 'helper chatter SECRET', parentAgentToolUseId: 'x' }],
      ['user-message', { text: 'SECRET REPORT', injected: 'specialist-report' }],
      ['assistant-text', { text: 'Done.' }],
      ['turn-complete', {}],
    ]);
    const md = await exported(pagerFor(file, 'native'));
    expect(md).toContain('## You\n\nlook at these\n\nAttached: photo of cat.png, notes.pdf\n\n## Your assistant\n\nA cat on a wall.\n\nDone.\n');
    expect(md).not.toMatch(/SECRET|first try|\/home\//);
  });

  it('Antigravity: the same line format, its own lane', async () => {
    const file = eventFile('agy.jsonl', [
      ['user-message', { text: 'hello' }],
      ['assistant-text', { text: 'hi there', partId: 'a' }],
      ['turn-complete', {}],
    ]);
    expect(await exported(pagerFor(file, 'native'))).toContain('## You\n\nhello\n\n## Your assistant\n\nhi there\n');
  });

  it('a chat that is not open is read from the saved conversation, in the lane the screen named', async () => {
    const file = eventFile('past.jsonl', [['user-message', { text: 'old question' }], ['assistant-text', { text: 'old answer' }]]);
    const asked: string[] = [];
    const sources: ChatExportSources = {
      nativeHistory: async () => null,
      page: async () => ({ events: [], cursor: null, hasMore: false, unresolved: true }),
      past: async (req) => {
        asked.push(req.provider);
        const page = await readTranscriptPage({ jsonlPath: file, sessionId: 'p', endOffset: req.before ?? null, format: 'native' });
        return { ok: true, ...page };
      },
    };
    const events = await readWholeChat(sources, { sessionId: 's', title: 'Old', provider: 'native' });
    expect(chatMarkdown(events!, 'Old')).toContain('old answer');
    expect(asked).toEqual(['native']);
  });

  it('a history that stops being readable part-way is refused, not saved short', async () => {
    let calls = 0;
    const sources: ChatExportSources = {
      nativeHistory: async () => null,
      page: async () => (++calls === 1
        ? { events: [], cursor: { path: 'f', offset: 10, sizeAtRead: 20 }, hasMore: true }
        : { events: [], cursor: null, hasMore: false, unresolved: true }),
      past: async () => ({ ok: false, error: 'no' }),
    };
    expect(await readWholeChat(sources, { sessionId: 's', title: 't' })).toBeNull();
  });

  it('a Claude Code record with no file list still names the attached file', () => {
    const events = [{ type: 'user-message', sessionId: 's', uuid: 'u', timestamp: at(0), data: { text: '/home/me/secret-folder/shot.png what is this' } }] as TranscriptEvent[];
    expect(chatMarkdown(events, 't')).toContain('## You\n\nwhat is this\n\nAttached: shot.png\n');
    const command = [{ type: 'user-message', sessionId: 's', uuid: 'u', timestamp: at(0), data: { text: '/model is broken, see notes.txt' } }] as TranscriptEvent[];
    expect(chatMarkdown(command, 't')).toContain('/model is broken, see notes.txt');
  });

  it('nothing to save is null, and the file name is safe everywhere', () => {
    expect(chatMarkdown([], 't')).toBeNull();
    expect(documentFileName('../a/b: "c"?')).toBe('a b c.md');
    expect(documentFileName('   ')).toBe('Chat.md');
    expect(documentFileName('x'.repeat(300))).toHaveLength(83);
    // A chat named from its first words is shortened with "…", which is not part of a file name anyone wants.
    expect(documentFileName('Run this exact command with the …')).toBe('Run this exact command with the.md');
    expect(documentFileName('…')).toBe('Chat.md');
  });
});

describe('the channel', () => {
  const def = chatExportChannels[0];
  const bind = (history: TranscriptEvent[] | null) => bindSessionOps({
    nativeHost: { getHistoryAsync: async () => history },
    transcriptPage: async () => ({ events: [], cursor: null, hasMore: false }),
  } as any);
  const chat = [
    { type: 'user-message', sessionId: 's', uuid: 'u', timestamp: at(0), data: { text: 'q' } },
    { type: 'assistant-text', sessionId: 's', uuid: 'a', timestamp: at(1), data: { text: 'r' } },
  ] as TranscriptEvent[];
  const run = (door: 'desktop' | 'remote') => def.handler({ sessionId: 's', title: 'My chat' }, { door } as any);

  it('the computer window writes the file the save box chose', async () => {
    bind(chat);
    const filePath = path.join(dir, 'chosen.md');
    save.dialog.mockResolvedValue({ canceled: false, filePath });
    expect(await run('desktop')).toEqual({ ok: true, saved: true, fileName: 'chosen.md' });
    expect(fs.readFileSync(filePath, 'utf8')).toContain('## You\n\nq');
    expect(save.dialog.mock.calls[0][0].defaultPath).toBe(path.join(os.tmpdir(), 'My chat.md'));
  });

  it('closing the save box is not a failure', async () => {
    bind(chat);
    save.dialog.mockResolvedValue({ canceled: true });
    expect(await run('desktop')).toEqual({ ok: false, canceled: true });
  });

  it('a file that cannot be written says why', async () => {
    bind(chat);
    save.dialog.mockResolvedValue({ canceled: false, filePath: path.join(dir, 'no-such-folder', 'x.md') });
    const res: any = await run('desktop');
    expect(res.ok).toBe(false);
    expect(res.error).toContain("Couldn't save the file: ENOENT");
  });

  it('a phone or browser gets the words to save itself, and no save box opens on the computer', async () => {
    bind(chat);
    const res: any = await run('remote');
    expect(res).toMatchObject({ ok: true, saved: false, fileName: 'My chat.md' });
    expect(res.markdown).toContain('## Your assistant\n\nr');
    expect(save.dialog).not.toHaveBeenCalled();
  });

  it('an empty chat saves nothing', async () => {
    bind([]);
    expect(await run('desktop')).toEqual({ ok: false, error: "There's nothing in this chat to save yet." });
  });
});

describe('a history that is only partly readable is never saved as whole', () => {
  const never = { nativeHistory: async () => null, page: async () => ({ events: [], cursor: null, hasMore: false, unresolved: true }) };

  it('refuses when a past chat page could not be read, not just when the reader says no', async () => {
    let n = 0;
    const got = await readWholeChat({
      ...never,
      past: async () => (n++ === 0
        ? { ok: true, events: [{ type: 'assistant-text', sessionId: 's', uuid: 'a', timestamp: at(1), data: { text: 'newest' } }], cursor: { path: 'p', offset: 100, sizeAtRead: 200 }, hasMore: true }
        : { ok: true, events: [], cursor: null, hasMore: false, unresolved: true }),
    } as ChatExportSources, { sessionId: 's', title: 't', provider: 'claude' });
    expect(got).toBeNull();
  });

  // One turn larger than a page's byte limit: the line lying across the page's edge used to be read by neither page.
  it('keeps every reply of one very large turn', async () => {
    const lines: unknown[] = [{ type: 'user', uuid: 'u', promptId: 'p', isMeta: false, timestamp: iso(0), message: { role: 'user', content: 'go' } }];
    const want: string[] = [];
    for (let i = 0; i < 12; i++) {
      want.push(`step ${i}`);
      lines.push({ type: 'assistant', uuid: `a${i}`, timestamp: iso(i), message: { role: 'assistant', content: [{ type: 'text', text: `step ${i} ${'x'.repeat(400_000)}` }] } });
    }
    const file = path.join(dir, 'huge.jsonl');
    fs.writeFileSync(file, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    const events = await readWholeChat(pagerFor(file, 'claude'), { sessionId: 's', title: 't' });
    const got = events!.filter((e) => e.type === 'assistant-text').map((e) => (e.data as { text: string }).text.split(' x')[0]);
    expect(got).toEqual(want);
  });
});
