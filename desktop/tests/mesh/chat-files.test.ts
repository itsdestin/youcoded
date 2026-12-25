import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ChatFiles } from '../../src/main/mesh/chat-files';
import { realFs } from '../../src/main/mesh/store/fsio';

// One record per chat for its file: what was recorded is what a restart follows.
describe('the record of a chat\'s file', () => {
  it('keeps the newest file and what it was taken up under, across a restart, one per chat', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-files-'));
    try {
      const a = new ChatFiles();
      await a.record(realFs, dir, 'claude-code:c', '/p/old.jsonl', 1);
      await a.record(realFs, dir, 'claude-code:c', '/p/new.jsonl', 2, 'entry-7');
      expect([a.resumeId('claude-code:c'), a.underOf('claude-code:c'), a.chatOf('/p/old.jsonl'), a.chatOf('/p/new.jsonl')]).toEqual(['new', 'entry-7', null, 'claude-code:c']);
      const b = new ChatFiles(); const taken: string[] = [];
      await b.load(realFs, dir, () => {}, (_c, f) => taken.push(f));
      expect([b.fileFor('claude-code:c'), b.underOf('claude-code:c'), taken]).toEqual(['/p/new.jsonl', 'entry-7', ['/p/new.jsonl']]);
      expect([...b]).toEqual([['claude-code:c', '/p/new.jsonl']]);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
  it('a new file noted but not yet recorded when the app was killed is followed at the next start, only if it is this chat\'s', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-files-'));
    try {
      const file = (n: string, text: string): string => { const f = path.join(dir, n); fs.writeFileSync(f, text); return f; };
      const old = file('old.jsonl', '{"a":1}\n{"a":2}\n'); const resumed = file('new.jsonl', '{"a":1}\n{"a":2}\n{"a":3}\n'); const other = file('other.jsonl', '{"b":1}\n');
      const a = new ChatFiles();
      await a.intend(realFs, dir, { chat: 'claude-code:c', from: old, file: resumed, at: 1 });
      await a.intend(realFs, dir, { chat: 'claude-code:d', from: old, file: other, at: 2 });
      const b = new ChatFiles(); await b.load(realFs, dir, () => {}, () => {});
      expect([b.fileFor('claude-code:c'), b.fileFor('claude-code:d')]).toEqual([resumed, null]);
      expect(fs.readdirSync(dir).filter((n) => n.startsWith('pending-'))).toEqual([]);
      const c = new ChatFiles(); await c.load(realFs, dir, () => {}, () => {});
      expect(c.fileFor('claude-code:c')).toBe(resumed);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
