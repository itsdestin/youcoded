// A word that only the assistant said was not found. Replies are indexed in their own files and ranked below what
// the person said.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { refreshTurns, turnsPath } from '../src/main/chatsearch-index/index-store';
import { searchTurnFiles } from '../src/main/chatsearch-index/search-files';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-replies-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const ccUser = (text: string) => JSON.stringify({ type: 'user', promptId: 'p', timestamp: '2026-01-02T00:00:00Z', message: { content: text } });
const ccReply = (content: unknown[], extra: object = {}) => JSON.stringify({ type: 'assistant', timestamp: '2026-01-01T00:00:00Z', message: { content }, ...extra });
const transcript = (name: string, lines: string[]) => {
  const file = path.join(dir, `${name}.jsonl`);
  fs.writeFileSync(file, lines.join('\n') + '\n');
  return { id: name, transcriptPath: file };
};

describe('searching what the assistant said', () => {
  it('finds it, after chats where the person said it, and leaves thinking and tool calls out', async () => {
    const conversations = [
      transcript('answered', [ccUser('what should I read'), ccReply([{ type: 'thinking', thinking: 'mulberry' }, { type: 'text', text: 'Try the quince book.' }, { type: 'tool_use', name: 'x', input: { q: 'mulberry' } }])]),
      transcript('asked', [ccUser('a quince recipe'), ccReply([{ type: 'text', text: 'Sure.' }])]),
      transcript('helper', [ccUser('hi'), ccReply([{ type: 'text', text: 'quince' }], { isSidechain: true })]),
    ];
    await refreshTurns({ dir, provider: 'claude', conversations });
    await refreshTurns({ dir, provider: 'claude', conversations, replies: true });

    const { hits, files } = await searchTurnFiles(dir, 'quince');
    expect(hits.map((h) => [h.id, !!h.reply])).toEqual([['asked', false], ['answered', true]]);
    expect(hits[1].snippet).toContain('quince book');
    expect(files).toBe(1); // the person's file is what says the index exists
    expect((await searchTurnFiles(dir, 'mulberry')).hits).toEqual([]);
    // The chatsearch tool's file still holds only the person's words.
    expect(fs.readFileSync(turnsPath(dir, 'claude'), 'utf8')).not.toContain('quince book');
  });
});
