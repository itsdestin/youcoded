// ripgrep exits 2 when one folder is unreadable even though it found matches; the matches must be kept.
import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';

let exitCode = 2;
let emitMatch = true;
let stderr = '';
vi.mock('child_process', () => ({
  spawn: () => {
    const child: any = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setTimeout(() => {
      if (stderr) child.stderr.emit('data', Buffer.from(stderr));
      if (emitMatch) {
        child.stdout.emit('data', Buffer.from(JSON.stringify({ type: 'match', data: { path: { text: './a.txt' }, lines: { text: 'hello\n' }, line_number: 1 } }) + '\n'));
      }
      child.emit('close', exitCode);
    }, 0);
    return child;
  },
}));

vi.mock('../src/main/logger', () => ({ log: () => {} }));

import { searchProjectContent } from '../src/main/artifacts/content-search';

describe('searchProjectContent partial errors', () => {
  it('keeps hits when ripgrep exits 2', async () => {
    exitCode = 2; emitMatch = true;
    const r = await searchProjectContent('/tmp', 'hello');
    expect(r.ok).toBe(true);
    expect(r.hits.length).toBe(1);
  });
  it('still fails on exit 2 with no hits and nothing to explain it', async () => {
    exitCode = 2; emitMatch = false; stderr = '';
    const r = await searchProjectContent('/tmp', 'hello');
    expect(r.ok).toBe(false);
    // No program name or exit code in words shown on screen.
    expect(r.error).toBe('the search tool stopped with an error');
  });
  // One protected folder must not turn every search with no match into a failure.
  it('is a finished search when only some files or folders could not be read', async () => {
    exitCode = 2; emitMatch = false;
    stderr = 'rg: ./data: Permission denied (os error 13)\nrg: .\\Temp: Access is denied. (os error 5)\n';
    expect(await searchProjectContent('/tmp', 'hello')).toEqual({ ok: true, hits: [], truncated: false });
  });
  it.each([
    ['the project folder itself is unreadable', 'rg: ./: Permission denied (os error 13)\n', 'the project folder could not be read'],
    ['something else went wrong too', 'rg: ./data: Permission denied (os error 13)\nrg: regex parse error\n', 'the search tool stopped with an error'],
  ])('fails when %s', async (_name, text, error) => {
    exitCode = 2; emitMatch = false; stderr = text;
    expect(await searchProjectContent('/tmp', 'hello')).toMatchObject({ ok: false, error });
  });
});
