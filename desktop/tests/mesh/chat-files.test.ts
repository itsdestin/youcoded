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
});
