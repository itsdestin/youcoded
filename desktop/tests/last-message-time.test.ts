// When a saved conversation's last message was sent, from the end of its file: the "3d Idle" of a chat reopened today.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { readLastMessageAt } from '../src/main/last-message-time';

let dir = '';
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-last-message-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
const file = (lines: unknown[]) => { const f = path.join(dir, 'c.jsonl'); fs.writeFileSync(f, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + '\n'); return f; };
const iso = (ms: number) => new Date(ms).toISOString();

describe('readLastMessageAt', () => {
  it('Claude Code: the last words from either side, past tool calls, tool answers and notes', async () => {
    const f = file([
      { type: 'user', promptId: 'p', timestamp: iso(1000), message: { content: 'hi' } },
      { type: 'assistant', timestamp: iso(2000), message: { content: [{ type: 'text', text: 'hello' }] } },
      { type: 'assistant', timestamp: iso(3000), message: { content: [{ type: 'tool_use' }] } },
      { type: 'user', promptId: 'p', timestamp: iso(4000), message: { content: [{ type: 'tool_result' }] } },
      { type: 'user', isMeta: true, promptId: 'p', timestamp: iso(5000), message: { content: 'note' } },
    ]);
    expect(await readLastMessageAt(f)).toBe(2000);
  });

  it('this app\'s own conversations: not the notices the app sent itself', async () => {
    const f = file([
      { type: 'user-message', timestamp: 1000, data: { text: 'hi' } },
      { type: 'assistant-text', timestamp: 2000, data: { text: 'yo' } },
      { type: 'user-message', timestamp: 3000, data: { text: 'done', injected: 'shell-complete' } },
      { type: 'tool-result', timestamp: 4000, data: {} },
    ]);
    expect(await readLastMessageAt(f)).toBe(2000);
  });

  it('a long file is read from the end only, and a run of tool calls falls back to the last line', async () => {
    const f = file([{ type: 'assistant-text', timestamp: 1, data: {} }, ...Array.from({ length: 900 }, (_, i) => ({ type: 'tool-result', timestamp: 10 + i, data: { x: 'y'.repeat(200) } }))]);
    expect(await readLastMessageAt(f)).toBe(909);
  });

  it('a missing, empty or unreadable file says nothing', async () => {
    expect(await readLastMessageAt(path.join(dir, 'nope'))).toBeNull();
    expect(await readLastMessageAt(file(['', 'not json']))).toBeNull();
  });
});
