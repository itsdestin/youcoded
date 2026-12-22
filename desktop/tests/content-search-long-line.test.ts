// One file with a huge single line (data export, minified script) must not end the search for every other file.
import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';

let chunks: Buffer[] = [];
const kill = vi.fn();
vi.mock('child_process', () => ({
  spawn: () => {
    const child: any = new EventEmitter();
    child.stdout = new EventEmitter();
    child.kill = kill;
    setTimeout(() => {
      for (const c of chunks) child.stdout.emit('data', c);
      child.emit('close', 0);
    }, 0);
    return child;
  },
}));

import { searchProjectContent } from '../src/main/artifacts/content-search';

const match = (file: string, text: string) =>
  JSON.stringify({ type: 'match', data: { path: { text: file }, lines: { text }, line_number: 1 } }) + '\n';
const inPieces = (s: string, size = 65_536): Buffer[] => {
  const out: Buffer[] = [];
  for (let i = 0; i < s.length; i += size) out.push(Buffer.from(s.slice(i, i + size)));
  return out;
};

describe('searchProjectContent with a very long line', () => {
  it('skips that line, keeps the matches after it and marks the answer incomplete', async () => {
    const huge = match('./export.json', 'needle' + 'x'.repeat(1_500_000));
    chunks = inPieces(match('./a.txt', 'needle a\n') + huge + match('./b.txt', 'needle b\n'));
    const r = await searchProjectContent('/tmp', 'needle');
    expect(r.hits.map((h) => h.path)).toEqual(['a.txt', 'b.txt']);
    expect(r).toMatchObject({ ok: true, truncated: true });
    expect(kill).not.toHaveBeenCalled();
  });

  it('drops a long line that arrives in one piece too', async () => {
    chunks = [Buffer.from(match('./export.json', 'x'.repeat(100_000)) + match('./b.txt', 'needle b\n'))];
    const r = await searchProjectContent('/tmp', 'needle');
    expect(r.hits.map((h) => h.path)).toEqual(['b.txt']);
    expect(r.truncated).toBe(true);
  });
});
