// THE RULES OF THE PERSONAL HISTORY REWRITE ARE FROZEN. Every device rebuilds its older GitHub history for itself (files/personal-history.ts), and two devices find their shared past only if both
// rebuild it IDENTICALLY. A rule changed between one device's switch and another's gives different commits, and files deleted since the split can come back.
// If this fails: do not just update the number. Keep the old rules for the rewrite (a copy that ownTrees uses), then change the live ones.
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { NEVER_SYNC_INBOUND, neverSyncRule } from '../../../src/main/mesh/files/inbound';
import { isAppPersonalPath, personalExcludeLines } from '../../../src/main/sync-spaces/personal-folders';
import { isNeverSyncPath } from '../../../src/main/sync-spaces/guards';

describe('the rules the Personal history rewrite uses', () => {
  it('have not changed', () => {
    const names = ['credentials', 'Credentials.pdf', 'secrets.txt', 'secrets.yaml', '.env', 'a.env', 'x (from L, 2026-01-01).pem', '.ssh/config', '.aws/credentials', 'Devices/router.md', 'Tags/a.txt', 'ProjectSync/a.json', 'Pages/x', '.youcoded/x', 'CONVER~1/claude/0b8f3e52-6c1e-4f0a-9d57-3a1c2e4b0001.json', 'notes.md'];
    const decided = names.map((p) => `${p}:${neverSyncRule(p) !== null}:${isAppPersonalPath(p)}:${isNeverSyncPath(p)}`);
    const rules = createHash('sha256').update(JSON.stringify([NEVER_SYNC_INBOUND.map((r) => [r.kind, r.pattern]), personalExcludeLines(), decided])).digest('hex').slice(0, 16);
    expect(rules).toBe('1ca9f9fa90ff2ebc');
  });
});
