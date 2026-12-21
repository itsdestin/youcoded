import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { spawnSync } from 'child_process';

const require = createRequire(import.meta.url);
const { applyAppHooks, stageHookScripts } = require('../scripts/install-hooks.js');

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

// WHY: the relay/title hooks used to be found by substring and replaced as a
// whole matcher group, deleting a user's own hooks that merely looked similar
// or shared the group.
describe('applyAppHooks leaves a user\'s own hooks alone', () => {
  // WHY path.join in the expectations: the app builds the command with path.join,
  // which yields backslashes on Windows; a hard-coded "/tmp/hooks/relay.js" never matched there.
  it("keeps a user's notify-relay.js hook and registers the app relay once", () => {
    const settings: any = {
      hooks: { PostToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'node ~/bin/notify-relay.js' }] }] },
    };
    applyAppHooks(settings, '/tmp/hooks');
    const cmds = settings.hooks.PostToolUse.flatMap((g: any) => g.hooks.map((h: any) => h.command));
    expect(cmds).toContain('node ~/bin/notify-relay.js');
    expect(cmds.filter((c: string) => c.includes(JSON.stringify(path.join('/tmp/hooks', 'relay.js'))))).toHaveLength(1);
  });

  it("keeps a user's hook sharing the app's relay group and removes duplicates", () => {
    const old = 'node "/old/relay.js"';
    const settings: any = {
      hooks: { Stop: [
        { matcher: 'x', hooks: [{ type: 'command', command: old }, { type: 'command', command: 'bash /u/mine.sh' }] },
        { matcher: '', hooks: [{ type: 'command', command: old }] },
      ] },
    };
    applyAppHooks(settings, '/tmp/hooks');
    const cmds = settings.hooks.Stop.flatMap((g: any) => g.hooks.map((h: any) => h.command));
    expect(cmds).toContain('bash /u/mine.sh');
    expect(cmds.filter((c: string) => c.endsWith('relay.js"'))).toEqual([`node ${JSON.stringify(path.join('/tmp/hooks', 'relay.js'))}`]);
  });

  it("keeps a user's PermissionRequest hook and a hook sharing the title group", () => {
    const settings: any = {
      hooks: {
        PermissionRequest: [{ matcher: '', hooks: [{ type: 'command', command: 'node ~/notify-relay.js' }] }],
        PostToolUse: [{ matcher: '', hooks: [{ type: 'command', command: 'bash /old/title-update.sh' }, { type: 'command', command: 'bash /u/mine.sh' }] }],
      },
    };
    applyAppHooks(settings, '/tmp/hooks');
    expect(JSON.stringify(settings.hooks.PermissionRequest)).toContain('notify-relay.js');
    const post = JSON.stringify(settings.hooks.PostToolUse);
    expect(post).toContain('mine.sh');
    expect(post).not.toContain('/old/title-update.sh');
  });
});

describe('stageHookScripts', () => {
  it('the staged hooks run in a home folder that declares its JavaScript as modules', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-hooks-home-'));
    try {
      fs.writeFileSync(path.join(home, 'package.json'), '{"type":"module"}');
      const stableDir = path.join(home, '.claude', 'youcoded-hooks');
      expect(stageHookScripts({ stamp: '1', stableDir }).hookDir).toBe(stableDir);
      for (const name of ['relay.js', 'relay-blocking.js']) {
        // Without the app's private socket name each one ends at once, saying nothing.
        const { CLAUDE_DESKTOP_PIPE: _none, ...env } = process.env;
        const run = spawnSync(process.execPath, [path.join(stableDir, name)], { env, input: '{}', encoding: 'utf8' });
        expect({ name, status: run.status, stderr: run.stderr }).toEqual({ name, status: 0, stderr: '' });
      }
    } finally { fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 }); }
  });
});
