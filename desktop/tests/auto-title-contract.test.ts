import { describe, it, expect } from 'vitest';
import path from 'path';
import { readSource } from './helpers/guard-scope';

// Pins the Auto-Title reminder's message block in hook-scripts/title-update.sh.
// Android clean rebuild (2026-10-14): the phone runs the desktop backend and installs these same
// hook scripts, so there is no second copy to keep identical; only the branch structure is pinned.

const desktopCopy = path.resolve(__dirname, '..', 'hook-scripts', 'title-update.sh');

/** The message-building block of the script. */
function messageBlock(script: string): string {
  const start = script.indexOf('if [ -z "$CURRENT_TOPIC" ]');
  const end = script.indexOf('ESCAPED=');
  expect(start, 'branch not found — did someone collapse it back to one message?').toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return script.slice(start, end);
}

describe('Auto-Title reminder contract', () => {
  const desktop = readSource(desktopCopy);

  it('builds a different message for a topic-less session than for a titled one', () => {
    const block = messageBlock(desktop);
    expect(block).toContain('else');
    expect(block).toContain('CURRENT_TOPIC');
  });
});

// WHY: a HOME with a space (Windows Git Bash, /c/Users/John Smith) broke the injected
// `echo "X" > <path>` command because the path was unquoted, so titles never saved.
describe('Auto-Title reminder with a space in HOME', () => {
  it('quotes the topic file path in the injected command', async () => {
    const { execFileSync } = await import('child_process');
    const fs = await import('fs');
    const os = await import('os');
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'at home '));
    try {
      const env = { ...process.env, HOME: home, YOUCODED_NAMING_MODE_FILE: '' };
      const out = execFileSync('bash', [desktopCopy], {
        input: JSON.stringify({ session_id: 'abc' }),
        env,
      }).toString();
      const msg: string = JSON.parse(out).hookSpecificOutput.additionalContext;
      // WHY ask bash for HOME: on Windows Git Bash rewrites C:\Users\…\Temp into its
      // own /tmp/… form, and that form is the one the injected Bash command needs.
      const bashHome = execFileSync('bash', ['-c', 'printf %s "$HOME"'], { env }).toString();
      expect(bashHome).toContain('at home ');
      expect(msg).toContain(`> "${bashHome}/.claude/topics/topic-abc"`);
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
