// WHY: the always-ask list must stop the same destructive commands however git/rm are spelled,
// without adding stops for harmless commands that merely mention those words.
import { describe, it, expect } from 'vitest';
import { decidePermission } from '../src/main/harness/permission-engine';
import { rulesForMode, DESTRUCTIVE_DENY_LIST } from '../src/shared/permission-types';

const layers = { presetRules: [], modeRules: rulesForMode('full-auto'), denyList: DESTRUCTIVE_DENY_LIST, rememberedRules: [] };
const act = (c: string) => decidePermission('Bash', c, layers).action;

describe('deny-list spellings', () => {
  it.each([
    'git -C /repo push --force origin main', 'git --no-pager push', 'git -C repo reset --hard HEAD~5',
    '/usr/bin/git push', '/bin/rm -rf ~/x', 'cd a && git -c k=v push', 'git -C "my repo" push',
    'git --git-dir=/x/.git push', 'git push origin', 'rm -rf x',
  ])('asks: %s', (c) => expect(act(c)).toBe('ask'));
  it.each([
    'git commit -m "fix push bug"', 'git add src/pushHandler.ts', 'git log --oneline -- push.ts',
    'cat docs/rm x', 'git -C /repo status', 'git log --oneline',
  ])('allows: %s', (c) => expect(act(c)).toBe('allow'));
});
