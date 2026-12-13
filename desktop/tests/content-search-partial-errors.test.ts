// ripgrep exits 2 when one folder is unreadable even though it found matches; the matches must be kept.
import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';

let exitCode = 2;
let emitMatch = true;
vi.mock('child_process', () => ({
  spawn: () => {
    const child: any = new EventEmitter();
    child.stdout = new EventEmitter();
    child.kill = () => {};
    setTimeout(() => {
      if (emitMatch) {
        child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'match', data: { path: { text: './a.txt' }, lines: { text: 'hello\n' }, line_number: 1 } }) + '\n'));
      }
      child.emit('close', exitCode);
    }, 0);
    return child;
  },
}));

import { searchProjectContent } from '../src/main/artifacts/content-search';

describe('searchProjectContent partial errors', () => {
  it('keeps hits when ripgrep exits 2', async () => {
    exitCode = 2; emitMatch = true;
    const r = await searchProjectContent('/tmp', 'hello');
    expect(r.ok).toBe(true);
    expect(r.hits.length).toBe(1);
  });
  it('still fails on exit 2 with no hits', async () => {
    exitCode = 2; emitMatch = false;
    const r = await searchProjectContent('/tmp', 'hello');
    expect(r.ok).toBe(false);
  });
});
