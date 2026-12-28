// A mesh test must never reach the live app's own files (coordinator, review 10, item 0): from 2026-11-27, mesh test runs under configs that did not
// move HOME appended 3,327 warning lines to the real ~/.claude/desktop.log. The log has one funnel (src/main/logger.ts), and it is test-aware itself,
// so the guarantee holds whatever the caller's vitest config says.
import * as os from 'node:os';
import * as nodePath from 'node:path';
import { describe, expect, it } from 'vitest';
import { logFilePath } from '../../src/main/logger';

const realHome = os.userInfo().homedir;                       // asked of the operating system on purpose: not process.env.HOME, which a test config redirects
const inside = (p: string, dir: string): boolean => p === dir || p.startsWith(dir + nodePath.sep);
// the person's own files: everything in the real home except the temp folder, which on Windows lies inside it
const isLive = (p: string): boolean => inside(p, realHome) && !inside(p, os.tmpdir());

describe('no mesh test can write to the real home folder', () => {
  it('the log a test run writes to is not under the real home, with the project config', () => {
    expect(isLive(logFilePath()), `log path ${logFilePath()}`).toBe(false);
  });
  it('and not under it either when the caller\'s config did not move HOME at all (every reviewer\'s config, and some scratch ones, did not)', () => {
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    try {
      process.env.HOME = realHome; process.env.USERPROFILE = realHome;                 // the state a config without a HOME redirect leaves
      const p = logFilePath();
      expect(isLive(p), `log path ${p}`).toBe(false);
      expect(inside(p, os.tmpdir()), `log path ${p} is in the temp folder`).toBe(true);
    } finally {
      if (saved.HOME === undefined) delete process.env.HOME; else process.env.HOME = saved.HOME;
      if (saved.USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = saved.USERPROFILE;
    }
  });
  // WHY boot-hook.ts is the one exception: it names Claude Code's chat folder (`~/.claude/projects`) for the chat feed, but only in test mode behind two environment variables, under the
  // HOME of the process (a rig's throwaway home). Nothing else in the mesh may look at the home folder.
  const ALLOWED = new Set(['boot-hook.ts',
    // mesh/files: inbound.ts only NAMES `.claude` as a folder a received project may never write into (a refusal list), and git-run.ts hands the process's own HOME to the git child it runs
    // (a test's redirected HOME, never a path it resolves itself).
    'inbound.ts', 'git-run.ts',
    // mesh/switchover: finds today's sync folders (`~/.claude/projects`, the conversations copy) for the one-time import and the rollback; reached only by the app's switch-over code, and tests give it a temp HOME.
    'inventory.ts', 'rollback.ts',
    // side-files/list.ts: a pattern that reads plan names (`.claude/plans/x.md`) out of a chat's own lines; it builds no path from the home folder (every folder comes from the chat roots).
    'side-files/list.ts',
    // boot-service.ts: the person's own "start with this computer" entry lives under the config folder (XDG, else ~/.config); it is not the chats or ~/.claude.
    'boot-service.ts',
    // chat-roots.ts names where each kind of chat keeps its files under the process's own HOME (the folders the app itself reads);
    // service-devices.ts only compares a listed folder with Home so Home is not counted as a project.
    'chat-roots.ts', 'service-devices.ts',
    // files/claude-notes.ts: names where Claude keeps a project's notes; it builds no path from the home folder (the folder comes from the chat roots).
    'claude-notes.ts']);
  it('the mesh code resolves no other path from the home folder', async () => {
    const fs = await import('node:fs'); const dir = nodePath.join(__dirname, '../../src/main/mesh');
    const hits: string[] = [];
    const walk = (d: string): void => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = nodePath.join(d, e.name); if (e.isDirectory()) walk(f); else if (/\.ts$/.test(e.name) && !/\.test\.ts$/.test(e.name) && !ALLOWED.has(e.name) && !ALLOWED.has(nodePath.relative(dir, f).split(nodePath.sep).join('/')) && /os\.homedir\(|process\.env\.(HOME|USERPROFILE)\b|\.claude\b/.test(fs.readFileSync(f, 'utf8'))) hits.push(f); } };
    walk(dir);
    expect(hits, 'mesh source files that look at the home folder or ~/.claude').toEqual([]);
  });
});
