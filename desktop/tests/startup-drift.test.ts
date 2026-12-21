// The drift check (test-conpty/check-startup-drift.mjs) compares Claude Code's
// startup dialogs structurally. These pin that it names the changes that broke
// the app before — and that its reading of the saved captures is stable.
import { describe, it, expect } from 'vitest';
import { readDialogShape, readScreenShape, shapeSummary, diffSummaries } from '../test-conpty/startup-dialog-shape.mjs';
import { FixtureTerminal, listPlanFixtures, loadPlanFixture, STARTUP_FIXTURE_DIR } from './helpers/plan-menu-fixtures';

const RULE = '─'.repeat(80);
const trust = (rows: string[]) => [RULE, ' Accessing workspace:', '', ' /tmp/x', '', ' Security guide', '', ...rows, '', ' Enter to confirm · Esc to cancel'];
const TODAY = shapeSummary(readDialogShape(trust([' ❯ No, exit', '   Yes, I trust this folder'])));

describe('startup-dialog drift diff', () => {
  it('names the 2.1.281 break: numbers gone, order swapped, cursor moved', () => {
    const before = shapeSummary(readDialogShape(trust([' ❯ 1. Yes, I trust this folder', '   2. No, exit'])));
    const { breaking } = diffSummaries('trust', before, TODAY);
    expect(breaking.join('\n')).toMatch(/how an option is picked changed: numbered-digits → cursor-arrows/);
    expect(breaking.join('\n')).toMatch(/options changed \[Yes, I trust this folder \| No, exit\] → \[No, exit \| Yes, I trust this folder\]/);
  });

  it('names a reworded heading (the 2.1.2xx trust rewrite)', () => {
    const before = shapeSummary(readDialogShape([RULE, ' Do you trust the files in this folder?', '', ' ❯ No, exit', '   Yes, I trust this folder', '', ' Enter to confirm · Esc to cancel']));
    expect(diffSummaries('trust', before, TODAY).breaking.join('\n')).toMatch(/heading changed/);
  });

  it('names a dialog that appears where there was none, and one that disappears', () => {
    expect(diffSummaries('d', { present: false }, TODAY).breaking[0]).toMatch(/now appears/);
    expect(diffSummaries('d', TODAY, { present: false }).breaking[0]).toMatch(/no longer appears/);
  });

  it('treats a temp path in the heading or body as the same dialog', () => {
    const a = shapeSummary(readDialogShape(trust([' ❯ No, exit', '   Yes, I trust this folder']).map((l) => l.replace('/tmp/x', '/tmp/startup-abc/project'))));
    expect(diffSummaries('trust', TODAY, a)).toEqual({ breaking: [], notes: [] });
  });

  it('reads every saved capture exactly as it recorded it (the comparison is stable)', async () => {
    for (const f of listPlanFixtures(STARTUP_FIXTURE_DIR)) {
      const fx = loadPlanFixture(f, STARTUP_FIXTURE_DIR) as any;
      for (const [i, m] of fx.marks.filter((x: any) => /^dialog-\d+-visible$/.test(x.label)).entries()) {
        const t = new FixtureTerminal(fx);
        await t.advanceToMark(m.label);
        // A first-install screen (kind 'screen': theme picker, sign-in choice) is read by its own reader, as the capture did.
        const read = fx.dialogs[i]?.kind === 'screen' ? readScreenShape : readDialogShape;
        const shape = shapeSummary(read(t.androidScreen().split('\n')));
        t.dispose();
        expect(diffSummaries(`${fx.key} dialog ${i + 1}`, fx.dialogs[i], shape)).toEqual({ breaking: [], notes: [] });
      }
    }
  });
});

// The daily job runs an UNTRUSTED package (npm's latest Claude Code), so its
// hardening is pinned: no token left behind, no shared npm cache, read-only
// permissions, and one retry so a flake does not send a red email.
import fs from 'fs';
import path from 'path';
describe('cc-startup-drift workflow', () => {
  const yml = fs.readFileSync(path.join(__dirname, '..', '..', '.github', 'workflows', 'cc-startup-drift.yml'), 'utf8').replace(/\r/g, '');
  it('checks out without persisting credentials', () => { expect(yml).toMatch(/persist-credentials:\s*false/); });
  it('does not use the shared npm cache', () => { expect(yml).not.toMatch(/^\s*cache:/m); });
  it('is read-only', () => {
    expect(yml).toMatch(/^permissions:\n\s+contents: read\s*$/m);
    expect(yml).not.toMatch(/:\s*write/);
  });
  it('retries the check once before failing', () => {
    expect(yml.match(/check-startup-drift\.mjs --latest --app/g)?.length).toBe(2);
  });
});

// Destin, 2026-11-19: phone alerts only when users are affected, a repeat says so and how long, a broken check says
// so, harmless changes are silent. Pins the wiring in all three daily Claude Code checks.
describe('daily Claude Code checks alert through the shared drift-alert action', () => {
  const wf = (f: string) => fs.readFileSync(path.join(__dirname, '..', '..', '.github', 'workflows', f), 'utf8').replace(/\r/g, '');
  const action = fs.readFileSync(path.join(__dirname, '..', '..', '.github', 'actions', 'drift-alert', 'action.yml'), 'utf8');
  for (const f of ['cc-startup-drift.yml', 'cc-popup-drift.yml', 'cc-send-drift.yml']) {
    it(`${f}: hands a verdict to the shared alert, which reads only run history`, () => {
      const y = wf(f);
      expect(y).toMatch(/uses: \.\/\.github\/actions\/drift-alert/);
      expect(y).toMatch(/verdict: \$\{\{ steps\.check\.outputs\.verdict \}\}/);
      expect(y).toContain(`workflow-file: ${f}`);
      expect(y).not.toMatch(/https:\/\/ntfy\.sh/);   // every ping goes through the action, worded one way
      expect(y).not.toMatch(/:\s*write/);
    });
  }
  it('only the startup check has a harmless "changed" verdict (exit 3), and it does not fail the run', () => {
    expect(wf('cc-startup-drift.yml')).toMatch(/"\$code" = 3 \] && \{ echo "verdict=changed"[^\n]*exit 0; \}/);
  });
  it('the alert words repeats with the day count and start date, and names a broken check', () => {
    expect(action).toContain('Repeat — still not fixed, day $day (since $since)');
    expect(action).toContain('the $CHECK check needs attention');
    expect(action).toMatch(/ok\|changed\)[\s\S]*?Nothing to send: users are not affected/);
  });

  it('the pop-up check only says users are affected when the app misread a screen or the message box vanished', async () => {
    const { exitCodeFor } = await import('../test-conpty/check-popup-drift.mjs');
    const missed = { error: 'step 2 (plan approval): never saw /x/' };
    expect(exitCodeFor({ failed: [], total: 6, appWrong: false })).toBe(0);
    expect(exitCodeFor({ failed: [missed], total: 6, appWrong: false })).toBe(3);
    expect(exitCodeFor({ failed: [missed], total: 6, appWrong: true })).toBe(1);
    expect(exitCodeFor({ failed: [missed], total: 1, appWrong: false })).toBe(1);
    expect(exitCodeFor({ failed: [{ error: 'message box never appeared' }], total: 6, appWrong: false })).toBe(1);
  });
});
