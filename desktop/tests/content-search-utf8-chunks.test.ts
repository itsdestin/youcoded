// A multi-byte character split across two stdout chunks must survive intact.
import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'events';

vi.mock('child_process', () => ({
  spawn: () => {
    const child: any = new EventEmitter();
    child.stdout = new EventEmitter();
    child.kill = () => {};
    setTimeout(() => {
      const line = JSON.stringify({ type: 'match', data: { path: { text: './café/日本.txt' }, lines: { text: 'héllo 日本\n' }, line_number: 3 } }) + '\n';
      const buf = Buffer.from(line, 'utf8');
      const cut = buf.indexOf(Buffer.from('é')) + 1; // split inside the 2-byte é
      child.stdout.emit('data', buf.subarray(0, cut));
      child.stdout.emit('data', buf.subarray(cut));
      child.emit('close', 0);
    }, 0);
    return child;
  },
}));

import { searchProjectContent } from '../src/main/artifacts/content-search';

describe('searchProjectContent utf8 chunking', () => {
  it('does not corrupt characters split across chunks', async () => {
    const r = await searchProjectContent('/tmp', 'x');
    expect(r.hits.length).toBe(1);
    expect(JSON.stringify(r.hits[0])).not.toContain('�');
    expect(r.hits[0].path).toContain('café');
  });
});
