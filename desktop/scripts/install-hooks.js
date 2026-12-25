#!/usr/bin/env node
// The app's own Claude Code hooks: where their scripts are staged and what goes in settings.json.
// Exports functions so main/launch-settings-chores.ts can write inside the one locked settings pass.
// Plain CommonJS: scripts/ is packaged and unpacked as is.
const fs = require('fs');
const path = require('path');
const os = require('os');

// --- Stable hook location ---
// An AppImage mounts somewhere new each launch, so a bundled path in settings.json would break every
// hook once the app closes. Scripts are copied under ~/.claude and settings point there.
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

// Never stage from a dev worktree: the installed app would run dev code.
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
      // recursive so a subdirectory would be staged too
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

// Replace per hook, not per group: a user's own hook may share the matcher group.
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

  // 21d1h, above the relay's 21d30m: Claude Code's timeout kills a hook with no decision.
  // Pinned by tests/permission-timeout-margins.test.ts.
  if (!settings.hooks['PermissionRequest']) {
    settings.hooks['PermissionRequest'] = [];
  }

  // Remove any old fire-and-forget relay for PermissionRequest
  settings.hooks['PermissionRequest'] = settings.hooks['PermissionRequest'].flatMap((g) => stripAppHooks(g, isAppRelay));

  upsert(settings.hooks['PermissionRequest'], isAppBlockingRelay, {
    matcher: '',
    hooks: [{ type: 'command', command: expectedBlockingCmd, timeout: 1818000 }],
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

  // --- Retired write-guard hook ---
  // Strip old registrations, which would fail every Write/Edit; keep a user's hooks in the same group.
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

  // Set the statusline only if unset or already ours: never overwrite a custom script.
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
