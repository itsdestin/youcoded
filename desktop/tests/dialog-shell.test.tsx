// @vitest-environment jsdom
// desktop/tests/dialog-shell.test.tsx
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { join } from 'node:path';
import { readSource } from './helpers/guard-scope';
import '@testing-library/jest-dom/vitest';
import { Dialog, DIALOG_WIDTHS, DIALOG_MAX_HEIGHTS } from '../src/renderer/components/ui/Dialog';
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';

// Guard for the one dialog shell. A RENDER test because the defect is structural: if callers must add the
// scroll body themselves, some forget and the dialog silently clips. You cannot get a Dialog whose body does
// not scroll.

afterEach(cleanup);

// createPortal renders into document.body; query from there.
function panel(): HTMLElement {
  const el = document.querySelector('[data-layer="2"].layer-surface');
  if (!el) throw new Error('no dialog panel rendered');
  return el as HTMLElement;
}

describe('Dialog shell', () => {
  it('renders nothing when closed', () => {
    render(<Dialog open={false} onClose={() => {}} title="Nope">body</Dialog>);
    expect(document.querySelector('.layer-surface')).toBeNull();
  });

  it('the panel is a flex column so its body can be bounded', () => {
    // This is the exact property SettingsPopup left to the caller.
    render(<Dialog open onClose={() => {}} title="Sound">body</Dialog>);
    expect(panel().className).toContain('flex');
    expect(panel().className).toContain('flex-col');
  });

  it('owns a scrolling body — the caller does not supply one', () => {
    render(<Dialog open onClose={() => {}} title="Sound"><p>tall</p></Dialog>);
    const body = panel().querySelector('.scroll-mask');
    expect(body, 'Dialog must render its own scroll region').not.toBeNull();
    // flex-1 is what gives the scroll region a bounded height inside the column.
    // Without it the body grows to fit content and overflow never engages.
    expect(body!.className).toContain('flex-1');
  });

  it('scrollBody={false} lets a caller own its whole surface', () => {
    // Appearance hands the panel to ThemeScreen; Remote access swaps in
    // SettingsExplainer. Those own their own scroll regions.
    render(<Dialog open onClose={() => {}} scrollBody={false}><p>custom</p></Dialog>);
    expect(panel().querySelector('.scroll-mask')).toBeNull();
  });

  it('a titled dialog gets an h2 and a close button', () => {
    const onClose = vi.fn();
    render(<Dialog open onClose={onClose} title="Sound &amp; Notifications">body</Dialog>);
    const heading = screen.getByRole('heading', { level: 2 });
    expect(heading).toBeInTheDocument();
    // h2, not h3: section labels inside the body are h3 (K1), so a h3 title
    // would make them siblings of the dialog's own name.
    expect(heading.tagName).toBe('H2');
    expect(screen.getByRole('button', { name: /close/i })).toBeInTheDocument();
  });

  it('titled dialogs use the selected 16px title and contained 8% divider', () => {
    render(<Dialog open onClose={() => {}} title="About">body</Dialog>);
    const header = panel().firstElementChild as HTMLElement;
    const title = screen.getByRole('heading', { name: 'About' });
    expect(title.className).toContain('text-base font-semibold');
    expect(header.className).toContain('min-h-14');
    expect(header.className).toContain('dialog-header');
    expect(header.className).not.toContain('border-b');
    // WHY: CSS and the rendered hook must agree; jsdom cannot compute mask or
    // gradient styles, so pin their exact shape alongside the real DOM classes.
    const css = readSource(join(__dirname, '..', 'src', 'renderer', 'components', 'ui', 'Dialog.css'));
    expect(css).toMatch(/\.dialog-header::after,\s*\[data-session-files-header\]::after\s*\{[^}]*left:\s*16px;[^}]*right:\s*16px;[^}]*var\(--edge-card\) 8%, var\(--edge-card\) 92%/);
  });

  it('every body, titled or not, scrolls under the app\'s one fade', () => {
    const { rerender } = render(<Dialog open onClose={() => {}} title="About">body</Dialog>);
    const titled = panel().querySelector('.dialog-scroll');
    expect(titled).toBeInTheDocument();
    expect(titled!.className).toContain('scroll-mask');
    // The look lives in scroll-mask.css only — Dialog.css no longer carries a private copy.
    const css = readSource(join(__dirname, '..', 'src', 'renderer', 'components', 'ui', 'Dialog.css'));
    expect(css).not.toMatch(/mask-image/);
    // The fade is even across the width: no side strip left unfaded, which lit every card's
    // edges as two bright stripes under the fade (project-switcher-2 P2-5, Backup & sync).
    const mask = readSource(join(__dirname, '..', 'src', 'renderer', 'styles', 'scroll-mask.css'));
    expect(mask).not.toMatch(/transparent 4%/);
    rerender(<Dialog open onClose={() => {}}>untitled</Dialog>);
    expect(panel().querySelector('.scroll-mask')).toBeInTheDocument();
    expect(panel().querySelector('.dialog-scroll')).toBeNull();
  });

  it('widths are named for what drives them, not t-shirt sizes', () => {
    // A dialog is one of three CONTENT kinds; each width comes from reading measure or a control floor.
    expect(Object.keys(DIALOG_WIDTHS).sort()).toEqual(['document', 'panel', 'prompt', 'wide']);
    expect(DIALOG_WIDTHS).toEqual({
      prompt: 'min(340px, 88vw)',    // two action buttons side by side: 322px floor
      panel: 'min(420px, 88vw)',     // 59ch at text-2xs, 51ch beside a control
      document: 'min(600px, 88vw)',  // 67ch at text-sm — long-form measure
      // 92vw, not 88: a workspace, not a card.
      wide: 'min(820px, 92vw)',
    });
  });

  it('every size holds the same proportion, not the same pixel height', () => {
    // Height is neither a share of the viewport (different per monitor) nor one flat number (wrong aspect
    // for narrow dialogs).
    const RATIO = 1.4;
    for (const size of Object.keys(DIALOG_WIDTHS) as (keyof typeof DIALOG_WIDTHS)[]) {
      const w = Number(DIALOG_WIDTHS[size].match(/(\d+)px/)![1]);
      const h = Number(DIALOG_MAX_HEIGHTS[size].match(/(\d+)px/)![1]);
      // `wide` is landscape: 1.4x of 820 exceeds any laptop screen, so it is capped BELOW its width.
      if (size === 'wide') expect(h, 'wide: landscape, capped below its width').toBeLessThan(w);
      else expect(h, `${size}: cap should be ${RATIO}x its ${w}px width`).toBe(Math.round(w * RATIO));
      // Always a constant scrim margin, never a viewport fraction.
      expect(DIALOG_MAX_HEIGHTS[size]).toContain('calc(100vh - 6rem)');
      expect(DIALOG_MAX_HEIGHTS[size]).not.toMatch(/\d+vh\)/);
    }
  });

  // jsdom re-serializes math functions, so round-trip the constant through the same CSSOM before comparing.
  // The non-empty check stops '' === '' passing if jsdom drops the value.
  function cssSerialized(prop: 'height' | 'maxHeight', value: string): string {
    const probe = document.createElement('div');
    probe.style[prop] = value;
    expect(probe.style[prop], `jsdom dropped ${prop}: ${value}`).not.toBe('');
    return probe.style[prop];
  }

  it('applies the cap for its own size and hugs content by default', () => {
    render(<Dialog open onClose={() => {}} title="X" size="prompt">body</Dialog>);
    expect(panel().style.maxHeight).toBe(cssSerialized('maxHeight', DIALOG_MAX_HEIGHTS.prompt));
    expect(panel().getAttribute('style')).not.toContain(`; height:`);
  });

  it('fill holds the full height for dialogs hosting sub-views', () => {
    // Sub-view dialogs would otherwise resize under the cursor.
    render(<Dialog open onClose={() => {}} title="X" fill>body</Dialog>);
    expect(panel().style.height).toBe(cssSerialized('height', DIALOG_MAX_HEIGHTS.panel));
  });
});

// ── The adoption guard ──
// The source-text half is the ast-grep rules no-hand-rolled-dialog-shell and
// no-hand-rolled-dialog-shell-exemption-still-applies (youcoded-dev scripts/ast-grep/rules/).

// Escape closing the top Dialog is the shell's job: without it, Escape does nothing, closes the panel UNDER
// the dialog, or closes two layers at once.
describe('Dialog — Escape', () => {
  it('closes the dialog, and only the top one', async () => {
    const { EscCloseProvider } = await import('../src/renderer/hooks/use-esc-close');
    const { fireEvent } = await import('@testing-library/react');
    const under = vi.fn(); const over = vi.fn();
    render(
      <EscCloseProvider>
        <Dialog open onClose={under} title="Under"><p>a</p></Dialog>
        <Dialog open onClose={over} title="Over" layer={3}><p>b</p></Dialog>
      </EscCloseProvider>,
    );
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(over).toHaveBeenCalledTimes(1);
    expect(under).not.toHaveBeenCalled();
  });

  it('a caller with its own layered Escape keeps it (its entry sits above the shell)', async () => {
    const { EscCloseProvider, useEscClose } = await import('../src/renderer/hooks/use-esc-close');
    const { fireEvent } = await import('@testing-library/react');
    const close = vi.fn(); const peel = vi.fn();
    function Caller() {
      useEscClose(true, peel);   // e.g. "close the sub-view first"
      return <Dialog open onClose={close} title="Layered"><p>c</p></Dialog>;
    }
    render(<EscCloseProvider><Caller /></EscCloseProvider>);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(peel).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
  });
});

// A popup over another popup on the same layer must put its scrim ABOVE the first popup's panel, or the panel
// stays sharp.
const z = (el: Element | null | undefined) => Number((el as HTMLElement | null)?.style.zIndex ?? NaN);

describe('a popup over a popup', () => {
  it('lifts the second scrim above the first popup panel, and gives the depth back on close', () => {
    const { rerender } = render(
      <EscCloseProvider>
        <Dialog open onClose={() => {}} title="First" noScreen="test">first</Dialog>
        <Dialog open onClose={() => {}} title="Second" noScreen="test">second</Dialog>
      </EscCloseProvider>,
    );
    const scrims = document.querySelectorAll('.layer-scrim');
    const panels = document.querySelectorAll('[role="dialog"]');
    expect(scrims).toHaveLength(2);
    const firstContent = panels[0].parentElement; // the centring wrapper carries the z-index
    const secondContent = panels[1].parentElement;
    expect(z(scrims[1])).toBeGreaterThan(z(firstContent));
    expect(z(secondContent)).toBeGreaterThan(z(scrims[1]));

    // Close both, open one: it is back at the base numbers.
    rerender(<EscCloseProvider><Dialog open={false} onClose={() => {}} title="First" noScreen="test">x</Dialog></EscCloseProvider>);
    rerender(<EscCloseProvider><Dialog open onClose={() => {}} title="Again" noScreen="test">again</Dialog></EscCloseProvider>);
    expect(z(document.querySelector('.layer-scrim'))).toBe(z(scrims[0]));
  });
});
