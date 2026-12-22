// @vitest-environment jsdom
// desktop/tests/setting-row-authority.test.tsx
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { SettingRow } from '../src/renderer/components/ui/SettingRow';
import { inScopeFiles, stripComments, readSource } from './helpers/guard-scope';

// Guard for K2 — the setting row.
//
// Two kinds of assertion here, for two different failure modes:
//
//   RENDER, for the shape. K2's whole prize is that "the drawer row and the
//   in-menu row become the same object", and that the description ALWAYS lives
//   in the left column under the title. Those are structural claims, so they
//   are checked against a real render.
//
//   ADOPTION. The way this erodes is not a bad edit to SettingRow — it is the
//   next popup hand-rolling `<div className="flex items-center
//   justify-between">` with a label and a <Toggle> in it, which looks fine in
//   isolation and only shows up as a fourth type size months later. Five
//   separate shapes got in exactly that way. WHY mostly not here (Plan B,
//   2026-09-16): those checks are ast-grep rules in youcoded-dev's
//   scripts/ast-grep/rules/ — no-hand-rolled-setting-row (the retired
//   recipes), no-hand-rolled-setting-row-toggle (a Toggle outside a control
//   slot) and no-button-styled-as-field. Only the exemption COUNTS below stay a
//   source read.

afterEach(cleanup);

function row(): HTMLElement {
  const el = document.querySelector('.bg-inset\\/50');
  if (!el) throw new Error('no row rendered');
  return el as HTMLElement;
}

describe('SettingRow densities', () => {
  // Both sizes below are Destin's, from looking at rendered UI: nav is change 51
  // (2026-07-16, "at 11px the title/subtitle gap read as too loose"), item is the
  // Sound preset list approved 2026-07-26. The spec asked for ONE size for every
  // row, which would have silently reverted the first of those.
  it('nav rows navigate: larger type and a chevron', () => {
    render(<SettingRow title="Appearance" description="Midnight" onClick={() => {}} />);
    expect(screen.getByText('Appearance').className).toContain('text-sm');
    expect(screen.getByText('Midnight').className).toContain('text-2xs');
    expect(row().querySelector('svg'), 'a row that navigates shows where it goes').not.toBeNull();
  });

  it('item rows are scanned: smaller type and no chevron', () => {
    render(<SettingRow variant="item" title="Reduced motion" description="Minimizes animations" control={<button>x</button>} />);
    expect(screen.getByText('Reduced motion').className).toContain('text-xs');
    expect(screen.getByText('Minimizes animations').className).toContain('text-3xs');
  });

  it('the two densities differ ONLY in type size', () => {
    // The consistency win K2 is actually buying is one geometry, one description
    // rule, one control vocabulary. If the variants ever diverge in padding,
    // radius or surface, a nav row and an item row stop stacking without a seam.
    render(<SettingRow title="A" onClick={() => {}} />);
    const nav = row().className;
    cleanup();
    render(<SettingRow variant="item" title="A" control={<span />} />);
    const item = row().className;
    for (const cls of ['px-3', 'py-2', 'rounded-lg', 'bg-inset/50', 'gap-3', 'items-center']) {
      expect(nav, `nav row missing ${cls}`).toContain(cls);
      expect(item, `item row missing ${cls}`).toContain(cls);
    }
  });
});

describe('SettingRow structure', () => {
  it('the description sits under the title, in the same column', () => {
    // THE one rule that retires all five shapes. The five were about placement,
    // not size: below the whole row (Sound), after the row (Buddy), as a K1
    // section label (Session Defaults, Skip permissions), and as a stray <p>
    // outside the container (Buddy again — two placements in ONE popup).
    render(<SettingRow variant="item" title="Show buddy floater" description="A small mascot" control={<span />} />);
    const title = screen.getByText('Show buddy floater');
    const desc = screen.getByText('A small mascot');
    expect(desc.parentElement, 'description must be a sibling of the title').toBe(title.parentElement);
    expect(title.parentElement!.className).toContain('flex-1');
  });

  it('a navigating row is a button; a row with a control is not', () => {
    // Nested buttons are invalid HTML and break keyboard focus, so a row that
    // holds its own interactive control must not also be one.
    render(<SettingRow title="Appearance" onClick={() => {}} />);
    expect(row().tagName).toBe('BUTTON');
    cleanup();
    render(<SettingRow variant="item" title="Enabled" control={<button>t</button>} />);
    expect(row().tagName).not.toBe('BUTTON');
  });

  it('a control row can take a whole-row click without double-firing', () => {
    // This is what the <label> wrappers around the Remote access toggles bought,
    // and what PerformancePopup hand-rolled as a closest('[role="switch"]')
    // guard. Without the stopPropagation, clicking the toggle would fire the
    // row handler too and land straight back where it started.
    const onRow = vi.fn();
    const onControl = vi.fn();
    render(
      <SettingRow variant="item" title="Enabled" onClick={onRow} control={<button onClick={onControl}>t</button>} />,
    );
    fireEvent.click(screen.getByText('t'));
    expect(onControl).toHaveBeenCalledTimes(1);
    expect(onRow, 'the control must not bubble into the row handler').not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Enabled'));
    expect(onRow).toHaveBeenCalledTimes(1);
  });

  it('onSelect renders a radio and makes the whole tile the hit target', () => {
    // K3's "any option needs a description" form is a K2 row with the Radio in
    // the icon slot. You should not have to aim at the 14px circle.
    const onSelect = vi.fn();
    render(<SettingRow variant="item" title="Chime" description="C5 → E5" selected onSelect={onSelect} />);
    const radio = screen.getByRole('radio');
    expect(radio).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByText('C5 → E5'));
    expect(onSelect).toHaveBeenCalled();
  });

  it('titles wrap by default and clip only when asked', () => {
    // Row titles are authored copy; clipping them silently loses words. Only a
    // filename the user chose is unbounded enough to need truncation.
    render(<SettingRow variant="item" title="Pin buddy above other windows (KDE only)" control={<span />} />);
    expect(screen.getByText(/Pin buddy/).className).not.toContain('truncate');
    cleanup();
    render(<SettingRow variant="item" title="my-sound.wav" truncateTitle control={<span />} />);
    expect(screen.getByText('my-sound.wav').className).toContain('truncate');
  });
});

// ── The adoption guard ──────────────────────────────────────────────────────


describe('setting row adoption', () => {
  /**
   * Every <Toggle> in scope that is NOT in a SettingRow's control slot, by file.
   *
   * A count rather than a bare file list, because SettingsPanel legitimately has
   * both: eight of its toggles are SettingRow controls now and two are not. A
   * file-level exemption would let a ninth hand-rolled toggle row in without a
   * word. Adding one here should mean writing down why — and adding the file to
   * the ignores: of the ast-grep rule no-hand-rolled-setting-row-toggle, which
   * holds every OTHER in-scope file at zero (youcoded-dev's check.sh fails if
   * the two lists differ).
   *
   * These are not oversights — each is a surface with a different job:
   */
  const TOGGLES_OUTSIDE_A_ROW: Record<string, { count: number; why: string }> = {
    'NewSessionForm.tsx': { count: 1, why: "the new-chat forms' Skip permissions row — a form, not a settings list" },
    'SessionMenuFooter.tsx': { count: 1, why: "the session menu's \"Launch in new window\" row, part of the new-chat form" },
    'SoundSettings.tsx': {
      count: 1,
      why: "Sound's category switch — "
        + 'the only row in the family whose label lives OUTSIDE it (in the tab above), '
        + 'so it has no title for the description to sit under',
    },
    // The Settings Toggle wrapper's definition moved here from SettingsPanel.tsx (2026-10-22 phone speed), so popups
    // that use it no longer pull all of Settings into the startup download.
    'settings-toggle.tsx': { count: 1, why: "the Settings Toggle wrapper's own definition" },
    // WHY count dropped 2 -> 1 (fix batch 1, 2026-09-24): the "Additional
    // backups" master toggle moved into a SettingRow's control slot when that
    // section was flattened out of its old border-dashed card (design guide
    // "Groups are flat"). The one remaining exemption is the main sync status
    // card's own enable toggle, which is not — the status card is a K6
    // per-item surface, not a settings row.
    'SyncMainBackup.tsx': { count: 1, why: 'K6 sync-space status card toggle — a per-item status surface, not a settings row' },
    'ProvidersSection.tsx': { count: 1, why: 'K6 provider list row' },
    // SyncSetupWizard.tsx left the list 2026-10-13 (small-fixes-3): its switch is the setting row now.
    'ResumeBrowser.tsx': { count: 1, why: 'L1 drawer — out of the dialog family entirely' },
    // The Resume browser's Skip permissions / new-window switches, moved into a
    // shared file (2026-09-16) so the Projects preview draws the same block.
    'ResumeOptions.tsx': { count: 2, why: 'the Resume browser\'s launch switches, shared with the Projects preview — same drawer styling, not a settings menu' },
    'LighterEffectsOffer.tsx': { count: 1, why: 'dialog footer: "Don\'t ask again" beside the filled button, built like Close session (P-15; lighter-effects deck, 2026-12-12)' },
    'CloseSessionPrompt.tsx': { count: 1, why: 'dialog footer: "Don\'t show again" beside the confirm button — a footer convention, not a settings row (P-15, 2026-08-26)' },
    'QuitSessionsPrompt.tsx': { count: 1, why: 'Destin\'s dictated layout (welcome-back design review 2, B-quit): the switch sits on the SAME row as the Close window button, not in a settings list' },
  };

  function togglesOutsideARow(src: string): number {
    const clean = stripComments(src);
    let n = 0;
    for (const m of clean.matchAll(/<(Ui)?Toggle\b/g)) {
      const before = clean.slice(0, m.index);
      const slot = before.lastIndexOf('control={');
      // In a control slot only if nothing has closed a tag since it opened.
      const inSlot = slot !== -1 && !before.slice(slot).includes('/>') && !before.slice(slot).includes('</');
      if (!inSlot) n++;
    }
    return n;
  }

  it('every exemption still exists and still applies', () => {
    // An exemption is a liability the moment it stops being true — the four in
    // the dialog guard included two that were simply wrong, written off on a
    // class string without reading the style object beneath it.
    // WHY still a source read: "exactly N Toggles outside a row in THIS file"
    // is a per-file count, which an ast-grep rule cannot express.
    // WHY the rule named in the messages (review of u8): the same files are listed
    // under that rule's ignores:, and youcoded-dev's check.sh fails when the two differ.
    const RULE = "the rule's ignores: in youcoded-dev scripts/ast-grep/rules/no-hand-rolled-setting-row-toggle.yml";
    const byName = new Map(inScopeFiles().map((p) => [p.split(/[\\/]/).pop()!, p]));
    for (const [file, { count, why }] of Object.entries(TOGGLES_OUTSIDE_A_ROW)) {
      const abs = byName.get(file);
      expect(abs, `${file} is exempted but no longer in scope — drop it, and remove it from ${RULE}`).toBeTruthy();
      expect(
        togglesOutsideARow(readSource(abs!)),
        `${file} (${why}) no longer has ${count} — update the count, or drop the exemption and remove it from ${RULE}`,
      ).toBe(count);
    }
  });
});
