// statusline.sh writes context REMAINING (never used) to ~/.claude/.context-<sessionId>,
// which feeds the status pill and the /usage card. The script is run, not read: a regex
// would pass on `100 - remaining`.

import { describe, it, expect } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';

const STATUSLINE = path.resolve(__dirname, '..', 'hook-scripts', 'statusline.sh');
const scriptSource = fs.readFileSync(STATUSLINE, 'utf8');

// 73.4 so every mutation lands on a different, recognisable number.
function payload(contextWindow: Record<string, unknown>): string {
  return JSON.stringify({
    session_id: 'guard-session',
    session_name: 'Guard Fixture',
    model: { display_name: 'Test Model' },
    context_window: contextWindow,
  });
}

// Node must be on PATH: the script shells out to `node` by name, and a PATH
// without it would silently take the "node failed" branch (REMAINING=100) and
// make these tests pass for the wrong reason.
function envWithHome(home: string): NodeJS.ProcessEnv {
  const sep = process.platform === 'win32' ? ';' : ':';
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    PATH: `${path.dirname(process.execPath)}${sep}${process.env.PATH ?? ''}`,
  };
}

function freshHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'youcoded-statusline-'));
  fs.mkdirSync(path.join(home, '.claude', 'toolkit-state'), { recursive: true });
  return home;
}

// Part 1: the parser itself under plain node, so it guards machines without bash.

// The inline `node -e "…"` program is lifted out and run verbatim (the shell rewrites
// nothing in it).
function extractParser(): string {
  const marker = 'node -e "';
  const start = scriptSource.indexOf(marker);
  // Loud, not silent: if the script is reformatted so this no longer finds the
  // parser, the guard must fail rather than quietly stop guarding anything.
  expect(start, 'statusline.sh no longer contains an inline `node -e "` parser').toBeGreaterThan(-1);
  const rest = scriptSource.slice(start + marker.length);
  const end = rest.indexOf('\n})"');
  expect(end, 'could not find the end of the inline parser in statusline.sh').toBeGreaterThan(-1);
  return rest.slice(0, end + 3);
}

// Field order of the \x1f-separated line the parser prints, which the script
// reads back as: SESSION_NAME, MODEL, REMAINING, SESSION_ID.
const REMAINING_FIELD = 2;

function runParser(json: string): string[] {
  const home = freshHome();
  const r = spawnSync(process.execPath, ['-e', extractParser()], {
    input: json,
    env: envWithHome(home),
    encoding: 'utf8',
  });
  expect(r.status, `parser exited ${r.status}: ${r.stderr}`).toBe(0);
  return r.stdout.replace(/\r?\n$/, '').split('\x1f');
}

describe('statusline.sh parser — what the auto-compact size is worked out from', () => {
  it('writes the token count, the window, the used percentage and the model id', () => {
    const home = freshHome();
    const input = JSON.stringify({ session_id: 's', model: { id: 'claude-opus-5-5', display_name: 'Opus' },
      context_window: { total_input_tokens: 192_736, context_window_size: 1_000_000, used_percentage: 48, remaining_percentage: 52 } });
    expect(spawnSync(process.execPath, ['-e', extractParser()], { input, env: envWithHome(home), encoding: 'utf8' }).status).toBe(0);
    expect(JSON.parse(fs.readFileSync(path.join(home, '.claude', '.session-stats-s.json'), 'utf8')))
      .toMatchObject({ inputTokens: 192_736, contextTokens: 1_000_000, contextUsedPercent: 48, modelId: 'claude-opus-5-5' });
  });
});

describe('statusline.sh parser — the context figure is what is LEFT', () => {
  it('passes remaining_percentage straight through, rounded', () => {
    const fields = runParser(payload({ remaining_percentage: 73.4 }));
    expect(fields[REMAINING_FIELD]).toBe('73');
    // Spelled out because this is the whole point: 27 is what an inversion to
    // `100 - remaining` would print, and it would look perfectly plausible.
    expect(fields[REMAINING_FIELD]).not.toBe('27');
  });

  it('does not read a used-style percentage', () => {
    // Only a used figure on the wire, no remaining figure at all. The script's
    // honest answer is its "assume a full window" fallback of 100 — NOT 27,
    // which is what reading (or being renamed to) a used field would give.
    const fields = runParser(payload({ used_percentage: 27 }));
    expect(fields[REMAINING_FIELD]).toBe('100');
  });

  it('reports a nearly-exhausted window as a small number, not a large one', () => {
    // The direction check with the colours' meaning attached: 8% left is the
    // RED end of the status bar's scale (red under 20 remaining). If the
    // number were inverted this would print 92 and paint green.
    const fields = runParser(payload({ remaining_percentage: 8 }));
    expect(Number(fields[REMAINING_FIELD])).toBe(8);
  });
});

// Part 2: the whole script writing the real file. Skipped without bash.

const hasBash = (() => {
  try {
    return spawnSync('bash', ['-c', 'exit 0']).status === 0;
  } catch {
    return false;
  }
})();

describe.skipIf(!hasBash)('statusline.sh end to end — the .context-<id> file', () => {
  function runScript(json: string) {
    const home = freshHome();
    // Run outside a git checkout so the branch probe does not depend on where tests live.
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'youcoded-nogit-'));
    const r = spawnSync('bash', [STATUSLINE], {
      input: json,
      cwd,
      env: envWithHome(home),
      encoding: 'utf8',
    });
    expect(r.status, `statusline.sh exited ${r.status}: ${r.stderr}`).toBe(0);
    return { stdout: r.stdout, home };
  }

  it('writes the remaining percentage, which is what the app reads back', () => {
    const { home } = runScript(payload({ remaining_percentage: 73.4 }));
    const written = fs.readFileSync(path.join(home, '.claude', '.context-guard-session'), 'utf8');
    expect(written).toBe('73');
  });

  it('prints a line that says what the number means', () => {
    // The user-visible half of the same fact. If the figure is ever changed to
    // "used", this sentence becomes a lie and this test says so.
    const { stdout } = runScript(payload({ remaining_percentage: 73.4 }));
    expect(stdout).toContain('Context Remaining: 73%');
    expect(stdout).not.toMatch(/Context Used/i);
  });

  it('writes a small number when little context is left', () => {
    const { home } = runScript(payload({ remaining_percentage: 8 }));
    expect(fs.readFileSync(path.join(home, '.claude', '.context-guard-session'), 'utf8')).toBe('8');
  });
});
