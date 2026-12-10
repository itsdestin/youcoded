import { describe, it, expect } from 'vitest';
import { filesAtMaxCount } from '../src/main/harness/tools/grep';

// WHY: paths with a colon (Windows drive letters) must not be split at the drive colon.
describe('filesAtMaxCount content mode with colons in paths', () => {
  it('keys by the real file, not the drive letter', () => {
    const lines: string[] = [];
    for (let i = 1; i <= 3; i++) lines.push(`D:/r/a.ts:${i}:x`);
    for (let i = 1; i <= 2; i++) lines.push(`D:/r/b.ts:${i}:y`);
    expect(filesAtMaxCount(lines.join('\n'), 'content', 3)).toEqual(['D:/r/a.ts']);
  });
  it('handles a posix filename containing a colon', () => {
    const out = ['a:b.ts:1:x', 'a:b.ts:2:x'].join('\n');
    expect(filesAtMaxCount(out, 'content', 2)).toEqual(['a:b.ts']);
  });
});
