import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const { applyAppHooks } = require('../scripts/install-hooks.js');

// WHY: write-guard.sh was removed from the app. A registration left in a
// user's settings.json would point at a missing script and fail on every
// Write/Edit, so applyAppHooks must strip it and never re-add it.
describe('applyAppHooks and the retired write-guard hook', () => {
  it('removes an old write-guard registration but keeps other PreToolUse hooks', () => {
    const settings: any = {
      hooks: {
        PreToolUse: [
          { matcher: 'Write|Edit', hooks: [{ type: 'command', command: 'bash "/x/write-guard.sh"' }] },
          { matcher: 'Bash', hooks: [{ type: 'command', command: 'bash /x/other.sh' }] },
        ],
      },
    };
    applyAppHooks(settings, '/tmp/hooks');
    const cmds = JSON.stringify(settings.hooks.PreToolUse);
    expect(cmds).not.toContain('write-guard.sh');
    expect(cmds).toContain('other.sh');
  });

  it("keeps a user's own hook that shares write-guard's matcher group", () => {
    const settings: any = {
      hooks: {
        PreToolUse: [
          { matcher: 'Write|Edit', hooks: [
            { type: 'command', command: 'bash "C:\\Users\\a\\write-guard.sh"' },
            { type: 'command', command: 'bash /x/mine.sh' },
          ] },
        ],
      },
    };
    applyAppHooks(settings, '/tmp/hooks');
    const group = settings.hooks.PreToolUse.find((m: any) => m.matcher === 'Write|Edit');
    expect(group.hooks.map((h: any) => h.command)).toEqual(['bash /x/mine.sh']);
  });

  it('does not register write-guard on a fresh settings object', () => {
    const settings: any = {};
    applyAppHooks(settings, '/tmp/hooks');
    expect(JSON.stringify(settings)).not.toContain('write-guard');
  });
});
