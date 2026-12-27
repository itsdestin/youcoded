// Which of Claude Code's real screens count as an approval: replayed from recordings, never drawn by hand. A key from
// another device is refused on these and steers the ordinary menus.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { Terminal } from '@xterm/headless';
import { isApprovalMenu } from '../src/main/session-screens';
import { readInputFocus } from '../src/shared/cc-input-focus';
import { visibleScreenTextOf } from '../src/shared/terminal-screen-text';
import { applyClaudeCodeWidths } from '../src/shared/terminal-widths';

/** Every screen a recording showed with a pop-up holding the keyboard. */
async function popups(file: string): Promise<string[]> {
  const d = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', file), 'utf8')) as { cols: number; rows: number; chunks: { b64: string }[] };
  const term = new Terminal({ cols: d.cols, rows: d.rows, allowProposedApi: true, scrollback: 60 });
  applyClaudeCodeWidths(term as never);
  const out: string[] = [];
  for (const c of d.chunks) {
    await new Promise<void>((r) => term.write(Buffer.from(c.b64, 'base64'), r));
    const screen = visibleScreenTextOf(term.buffer.active as never, term.rows);
    if (screen && readInputFocus(screen).kind === 'popup') out.push(screen);
  }
  return out;
}

describe('approval screens', () => {
  it.each([
    ['approval-screens/cc-2.1.358-mcp-one-100x35.json', 'Continue without using this MCP server'],
    ['approval-screens/cc-2.1.358-mcp-two-100x35.json', 'Enable selected'],
    ['approval-screens/cc-2.1.358-bypass-untrusted-100x35.json', 'Yes, I accept'],
    ['popup-corpus/held-peer-message.json', 'Deliver this message to Claude'],
    ['popup-corpus/fs-perm-edit.json', 'Do you want to make this edit'],
    ['approval-screens/cc-2.1.358-plan-approval.json', 'Yes, manually approve edits'],
    ['approval-screens/cc-2.1.358-popup-over-draft.json', 'Send or clear your message to answer'],
  ])('%s', async (file, words) => {
    const shown = (await popups(file)).filter((s) => s.includes(words));
    expect(shown.length).toBeGreaterThan(0);
    expect(isApprovalMenu(shown.at(-1)!)).toBe(true);
  }, 30_000);

  it.each(['model', 'theme', 'config', 'memory', 'export', 'resume', 'effort', 'permissions', 'hooks', 'status', 'help', 'login'])('/%s can still be steered', async (name) => {
    const screens = await popups(`popup-corpus/fs-slash-${name}.json`);
    expect(screens.filter(isApprovalMenu)).toEqual([]);
  }, 30_000);
  it('the rewind list can still be steered', async () => {
    expect((await popups('popup-corpus/fs-rewind.json')).filter(isApprovalMenu)).toEqual([]);
  }, 30_000);
});
