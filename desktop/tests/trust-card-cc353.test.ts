// The newer folder-trust wording (Claude Code 2.1.353+) still draws the short card, with the whole folder
// path, from real captures at three widths; the long-path ones wrap it behind a "│ " bar.
import { describe, it, expect, afterEach } from 'vitest';
import { parseInkSelect, menuToButtons } from '../src/shared/ink-select-parser';
import { trustSummary } from '../src/renderer/components/PromptCard';
import { FixtureTerminal, loadPlanFixture, STARTUP_FIXTURE_DIR } from './helpers/plan-menu-fixtures';

const open: FixtureTerminal[] = [];
afterEach(() => { while (open.length) open.pop()!.dispose(); });

async function card(file: string) {
  const t = new FixtureTerminal(loadPlanFixture(file, STARTUP_FIXTURE_DIR));
  open.push(t);
  await t.advanceToMark('dialog-1-visible');
  const menu = parseInkSelect(t.screen())!;
  return { promptId: 'p', title: menu.title, description: menu.description, buttons: menuToButtons(menu), completed: false } as never;
}

const LONG = '/tmp/claude-1000/s/275718669273/scratchpad/life6/a-rather-long-folder-name-for-wrapping/Projects/Biology 201 and Chemistry coursework/startup-untrusted-';

describe('trust card with Claude Code 2.1.356', () => {
  for (const size of ['100x35', '50x30', '180x50']) {
    it(`names the folder at ${size}`, async () => {
      const got = trustSummary(await card(`cc-2.1.356-untrusted-${size}.json`));
      expect(got?.name).toBe('project');
      expect(got?.path).toMatch(/^\/tmp\/startup-untrusted-\w+\/project$/);
    });
    it(`joins a wrapped folder path at ${size}`, async () => {
      const got = trustSummary(await card(`cc-2.1.356-untrusted-longpath-${size}.json`));
      expect(got?.name).toBe('project');
      expect(got?.path.startsWith(LONG), got?.path).toBe(true);
    });
  }
});
