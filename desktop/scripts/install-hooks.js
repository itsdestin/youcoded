#!/usr/bin/env node
// The app's OWN Claude Code hooks (relay, permission relay, auto-title,
// statusline): where their scripts are staged and what their
// settings.json entries look like.
//
// WHY this file exports functions instead of running on require (2026-09-16
// audit W3/D5/W4): it used to copy every script over itself, then read,
// mutate and unconditionally rewrite ~/.claude/settings.json on every launch,
// with its own reader and writer. Now `stageHookScripts()` skips the copy when
// the staged version stamp already matches this build, and `applyAppHooks()`
// edits a settings object it is handed — main/launch-settings-chores.ts runs
// it inside claude-settings.ts's single locked read/compare/write, so nothing
// is written when nothing changed. It stays plain CommonJS under scripts/
// because that directory is packaged (and asar-unpacked) as-is.
const fs = require('fs');
const path = require('path');
const os = require('os');

// --- Resolve hook scripts to a STABLE location -----------------------------
//
// In packaged builds __dirname is inside app.asar; the hook scripts are
// extracted to app.asar.unpacked so Claude Code (an external process) can read
// them. But on Linux YouCoded ships as an AppImage, which mounts at a
// *different* random /tmp/.mount_XXXXXX path on EVERY launch. Baking that
// volatile path into ~/.claude/settings.json means every hook (relay,
// auto-title, statusline) silently breaks the moment the app is closed — and
// for any `claude` CLI session run outside the app.
//
// Fix: copy the bundled hook scripts into a fixed directory under ~/.claude
// (once per app version — see the stamp), and point settings.json at that
// stable copy instead.
const rawHookSrcDir = path.resolve(__dirname, '..', 'hook-scripts');
const HOOK_SRC_DIR = rawHookSrcDir.replace(`app.asar${path.sep}`, `app.asar.unpacked${path.sep}`);

// Resolved per call so a stubbed os.homedir (tests) is honoured.
function stableHookDir() {
  return path.join(os.homedir(), '.claude', 'youcoded-hooks');
}

// The stamp file: "<app version>|<packaged|dev>". A downgrade, an upgrade, or
// switching between a packaged build and an unpackaged one all change it, so
// each restages; the same build launched twice does not.
const VERSION_STAMP_FILE = '.version';

// Safety: refuse to run when the bundled scripts live inside a dev worktree.
// settings.json is a shared resource — staging worktree-version scripts into
// the stable dir would have the installed app run dev code. Belt-and-suspenders
// backstop for the YOUCODED_PROFILE gate in main.ts.
function isWorktreeSource(srcDir = HOOK_SRC_DIR) {
  return srcDir.includes(`${path.sep}.worktrees${path.sep}`);
}

// Copy every bundled hook script into the stable dir (overwrites, so app
// updates propagate) unless the stable dir already carries this build's stamp.
// Returns the directory settings.json should reference — the stable copy, or
// the bundled dir as a fallback if staging failed — and whether a copy ran.
function stageHookScripts({ stamp, srcDir = HOOK_SRC_DIR, stableDir = stableHookDir() }) {
  try {
    fs.mkdirSync(stableDir, { recursive: true });
    const stampPath = path.join(stableDir, VERSION_STAMP_FILE);
    let current = null;
    try { current = fs.readFileSync(stampPath, 'utf8'); } catch { /* never staged, or pre-stamp layout */ }
    // Trust a matching stamp only while the critical script is actually there
    // (a user who cleared the directory by hand must get it back).
    if (current === stamp && fs.existsSync(path.join(stableDir, 'relay.js'))) {
      return { hookDir: stableDir, copied: false };
    }
    for (const file of fs.readdirSync(srcDir)) {
      // recursive:true so a future lib/ subdir (statusline.sh sources one) copies too.
      fs.cpSync(path.join(srcDir, file), path.join(stableDir, file), { recursive: true });
      if (file.endsWith('.sh')) fs.chmodSync(path.join(stableDir, file), 0o755);
    }
    // usage-fetch.js is no longer bundled (legal reason: tests/statusline-rate-limits.test.ts).
    // The copy loop above only adds and overwrites, so remove the copy earlier
    // app versions staged here; no token-reading code should be left on disk.
    try { fs.rmSync(path.join(stableDir, 'usage-fetch.js'), { force: true }); } catch { /* best effort */ }
    // WHY: the scripts are CommonJS `.js` files. A package.json with "type": "module" in the person's home folder would make node
    // read them as modules and every hook, permission cards included, would fail; the nearest package.json wins, so ours settles it.
    fs.writeFileSync(path.join(stableDir, 'package.json'), '{"type":"commonjs"}\n', 'utf8');
    // Trust the stable dir only if the critical script actually landed; stamp
    // it only then, so a half-failed copy is retried next launch.
    if (fs.existsSync(path.join(stableDir, 'relay.js'))) {
      try { fs.writeFileSync(stampPath, stamp, 'utf8'); } catch { /* unstamped = restage next time */ }
      return { hookDir: stableDir, copied: true };
    }
  } catch (e) {
    console.warn('install-hooks: failed to stage hook scripts to ' + stableDir + ':', e.message);
  }
  // Fallback: a volatile path is still better than a missing one.
  return { hookDir: srcDir, copied: true };
}

// Fire-and-forget events use the standard relay
const FIRE_AND_FORGET_EVENTS = [
  'PreToolUse',
  'PostToolUse',
  'PostToolUseFailure',
  'Stop',
  'UserPromptSubmit',
  'SessionStart',
  'SessionEnd',
  'Notification',
  'SubagentStart',
  'SubagentStop',
];

// WHY basename match, not substring: 'relay.js' also appears inside a user's
// own 'node ~/bin/notify-relay.js'. Requiring a path separator/quote/space right
// before the name means only a script actually called relay.js (the app's) matches.
const isAppRelay = (h) => typeof h?.command === 'string' && /(^|[\\/\s"'])relay\.js["']?\s*$/.test(h.command);
const isAppBlockingRelay = (h) => typeof h?.command === 'string' && /(^|[\\/\s"'])relay-blocking\.js["']?\s*$/.test(h.command);
const isAppTitle = (h) => typeof h?.command === 'string' && /[\\/]title-update(\.sh)?["']?\s*$/.test(h.command);

// Drop only the app's own hooks from a matcher group; a group goes away only
// once nothing else is left in it.
function stripAppHooks(group, isApp) {
  if (!group || !Array.isArray(group.hooks) || !group.hooks.some(isApp)) return [group];
  const kept = group.hooks.filter((h) => !isApp(h));
  return kept.length ? [{ ...group, hooks: kept }] : [];
}

// Put the app's entry where its old hook was (or append), counting a change
// as a repair. WHY per hook, not per group: a user's own hook may share the
// app's matcher group; it must survive, and any duplicate app hooks in later
// groups are removed so the app is registered exactly once.
function upsert(list, isApp, entry, stats) {
  const before = JSON.stringify(list);
  const idx = list.findIndex((g) => g?.hooks?.some?.(isApp));
  const rebuilt = [];
  list.forEach((g, i) => {
    if (i === idx) rebuilt.push(entry);
    rebuilt.push(...stripAppHooks(g, isApp));
  });
  if (idx < 0) rebuilt.push(entry);
  list.splice(0, list.length, ...rebuilt);
  if (idx >= 0 && JSON.stringify(list) !== before) stats.repaired++;
}

// Mutate `settings` (the parsed ~/.claude/settings.json) so every app-owned
// hook points at `hookDir`. Pure over the object: no file I/O.
function applyAppHooks(settings, hookDir, srcDir = HOOK_SRC_DIR) {
  const stats = { repaired: 0 };
  if (!settings.hooks) {
    settings.hooks = {};
  }

  const expectedRelayCmd = `node ${JSON.stringify(path.join(hookDir, 'relay.js'))}`;
  const expectedBlockingCmd = `node ${JSON.stringify(path.join(hookDir, 'relay-blocking.js'))}`;

  // Register fire-and-forget events with standard relay
  for (const event of FIRE_AND_FORGET_EVENTS) {
    if (!settings.hooks[event]) {
      settings.hooks[event] = [];
    }

    // Replaces any existing app relay hook (may have a stale path from a previous install)
    upsert(settings.hooks[event], isAppRelay, {
      matcher: '',
      hooks: [{ type: 'command', command: expectedRelayCmd, timeout: 10 }],
    }, stats);
  }

  // Register PermissionRequest with blocking relay. Tier-3 backstop: 3h —
  // 30m ABOVE the relay's 2h30m so Claude Code's own timeout never wins (it
  // kills the hook with no decision; see relay-blocking.js). Margins are
  // load-bearing; pinned by tests/permission-timeout-margins.test.ts.
  if (!settings.hooks['PermissionRequest']) {
    settings.hooks['PermissionRequest'] = [];
  }

  // Remove any old fire-and-forget relay for PermissionRequest
  settings.hooks['PermissionRequest'] = settings.hooks['PermissionRequest'].flatMap((g) => stripAppHooks(g, isAppRelay));

  upsert(settings.hooks['PermissionRequest'], isAppBlockingRelay, {
    matcher: '',
    hooks: [{ type: 'command', command: expectedBlockingCmd, timeout: 10800 }],
  }, stats);

  // --- Auto-titling hook ---
  // Always use the app-bundled title-update script (app owns session naming),
  // resolved via the stable hook dir so it survives across AppImage launches.
  const activeTitlePath = path.join(hookDir, 'title-update.sh');

  if (!settings.hooks['PostToolUse']) {
    settings.hooks['PostToolUse'] = [];
  }

  upsert(settings.hooks['PostToolUse'], isAppTitle, {
    matcher: '',
    hooks: [{ type: 'command', command: `bash ${JSON.stringify(activeTitlePath)}`, timeout: 10 }],
  }, stats);

  // --- Write-guard hook (retired) ---
  // WHY: write-guard.sh was deleted from the app, so a registration left in
  // settings.json would point at a missing script and fail on every Write/Edit.
  // Strip any earlier registration instead of re-adding it.
  // WHY per hook, not per group: a user's own hook may share the matcher group;
  // only write-guard's entry goes, and a group is dropped only once it is empty.
  // Non-array / null shapes are left alone rather than throwing mid-install.
  if (Array.isArray(settings.hooks['PreToolUse'])) {
    const isWriteGuard = (h) => typeof h?.command === 'string' && h.command.includes('write-guard.sh');
    settings.hooks['PreToolUse'] = settings.hooks['PreToolUse'].flatMap((matcher) => {
      if (!matcher || !Array.isArray(matcher.hooks) || !matcher.hooks.some(isWriteGuard)) return [matcher];
      const kept = matcher.hooks.filter((h) => !isWriteGuard(h));
      return kept.length ? [{ ...matcher, hooks: kept }] : [];
    });
  }

  // --- Remove done-sound.sh (app handles completion sounds natively) ---
  if (settings.hooks['Stop']) {
    settings.hooks['Stop'] = settings.hooks['Stop'].filter((matcher) =>
      !matcher.hooks?.some((h) => h.command?.includes('done-sound'))
    );
  }

  // --- Statusline ---
  // Always use the app-bundled statusline script (app owns context % display).
  // Only set if unset or pointing to a known youcoded-core/app path — don't overwrite
  // custom user scripts.
  const activeStatuslinePath = path.join(hookDir, 'statusline.sh');
  const currentStatuslineCmd = settings.statusLine?.command || '';
  const isOurStatusline = !currentStatuslineCmd
    || currentStatuslineCmd.includes('statusline.sh')
    || currentStatuslineCmd.includes('youcoded-core')
    || currentStatuslineCmd.includes('youcoded');

  if (isOurStatusline) {
    settings.statusLine = {
      type: 'command',
      command: `bash ${JSON.stringify(activeStatuslinePath)}`,
    };
  }

  return stats;
}

// Deploy the Auto-Title instruction to ~/.claude/CLAUDE.md if not already present.
const autoTitleMarker = '## Auto-Title';
const autoTitleInstruction = `
## Auto-Title

When you see an \`[Auto-Title]\` reminder, do exactly what it asks, before continuing your response. If it says the conversation has no title yet, use Bash to write a 3-5 word Title Case summary to the file path it names. If it tells you the current title and that title still describes the conversation, do nothing at all — no tool call, no comment.
`;
function deployAutoTitleInstruction() {
  const claudeMdPath = path.join(os.homedir(), '.claude', 'CLAUDE.md');
  try {
    if (fs.existsSync(claudeMdPath)) {
      const content = fs.readFileSync(claudeMdPath, 'utf8');
      if (!content.includes(autoTitleMarker)) {
        fs.appendFileSync(claudeMdPath, autoTitleInstruction);
      }
    } else {
      fs.mkdirSync(path.dirname(claudeMdPath), { recursive: true });
      fs.writeFileSync(claudeMdPath, '# CLAUDE.md\n' + autoTitleInstruction);
    }
  } catch (e) {
    console.warn('Failed to deploy Auto-Title instruction:', e.message);
  }
}

module.exports = {
  HOOK_SRC_DIR,
  FIRE_AND_FORGET_EVENTS,
  isWorktreeSource,
  stageHookScripts,
  applyAppHooks,
  deployAutoTitleInstruction,
};
