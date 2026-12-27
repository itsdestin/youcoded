// A removed helper's entry leaves the helper notes file; nothing else in the file changes.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { dropHelpers } from '../../src/main/mesh/version-erase-sides';

describe('dropHelpers', () => {
  it('takes only the named helpers’ entries, keeping fields it does not know; a file it cannot read is left', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'erase-notes-'));
    try {
      const f = path.join(dir, 'chat.delegations.json');
      const stay = { childId: 'child-stay-01', description: 'stays', extra: { a: 1 } };
      fs.writeFileSync(f, JSON.stringify({ v: 1, other: true, delegations: [stay, { childId: 'child-gone-01', description: 'goes' }] }));
      expect(await dropHelpers(f, (id) => id === 'child-gone-01')).toBe(true);
      expect(JSON.parse(fs.readFileSync(f, 'utf8'))).toEqual({ v: 1, other: true, delegations: [stay] });
      fs.writeFileSync(f, '{ not json');
      expect(await dropHelpers(f, () => true)).toBe(true);
      expect(fs.readFileSync(f, 'utf8')).toBe('{ not json');
      expect(await dropHelpers(path.join(dir, 'none.json'), () => true)).toBe(true);
      expect(fs.readdirSync(dir)).toEqual(['chat.delegations.json']);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
