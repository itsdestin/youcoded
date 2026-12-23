// @vitest-environment jsdom
// desktop/tests/callout-authority.test.tsx
import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { Callout } from '../src/renderer/components/ui/Callout';
import { inScopeFiles, readSource, stripComments } from './helpers/guard-scope';

// Guard for K4, THE notice box: every warning/error/info notice is this tinted box, its own buttons go
// INSIDE at the right, and colour is in the box only, never in words.

afterEach(cleanup);

// The body slot is a <div>, so the surface is its PARENT — not `closest('div')`,
// which would return the body itself.
function surface(): HTMLElement {
  return screen.getByText('body').parentElement as HTMLElement;
}

describe('Callout', () => {
  // Order is sentence, Details, buttons, in every shape.
  it('puts its buttons below the Details fold, whichever shape it is', () => {
    for (const shape of [{}, { compact: true }, { actionsPlacement: 'below' as const }]) {
      cleanup();
      render(<Callout tone="danger" details="ENOSPC" actions={<button>Try again</button>} {...shape}>body</Callout>);
      const fold = screen.getByText('Details');
      const button = screen.getByRole('button', { name: 'Try again' });
      expect(fold.compareDocumentPosition(button) & Node.DOCUMENT_POSITION_FOLLOWING, JSON.stringify(shape)).toBeTruthy();
    }
  });

  it('has one geometry across all three tones', () => {
    const structural = new Set<string>();
    for (const tone of ['info', 'warning', 'danger'] as const) {
      cleanup();
      render(<Callout tone={tone}>body</Callout>);
      const el = surface();
      for (const cls of ['rounded-lg', 'p-3', 'border']) {
        expect(el.className, `${tone} missing ${cls}`).toContain(cls);
      }
      // Everything except the tone's own color pair (the classes carrying "/").
      structural.add(el.className.split(/\s+/).filter((c) => c && !c.includes('/')).sort().join(' '));
    }
    expect(structural.size, 'tones must not diverge in geometry').toBe(1);
  });

  it('each tone carries its own surface and border', () => {
    // Preserves change 14's rule (accent = info, amber = warning) and adds the
    // danger tone the old set was missing — which is why SyncPanel had to
    // hand-roll one.
    const expected: Record<string, string[]> = {
      info: ['bg-accent/10', 'border-accent/25'],
      warning: ['bg-amber-500/10', 'border-amber-500/25'],
      danger: ['bg-destructive/10', 'border-destructive/50'],
    };
    for (const [tone, classes] of Object.entries(expected)) {
      cleanup();
      render(<Callout tone={tone as 'info'}>body</Callout>);
      for (const c of classes) expect(surface().className, tone).toContain(c);
    }
  });

  it('collapsible: the title is the one visible line and the body opens under it', () => {
    render(<Callout tone="warning" collapsible title="2 conversations not syncing">body</Callout>);
    const summary = screen.getByText('2 conversations not syncing').closest('summary') as HTMLElement;
    expect(summary).not.toBeNull();
    // The arrow is the summary's LAST child — on the right, not the left.
    expect(summary.lastElementChild?.tagName.toLowerCase()).toBe('svg');
    const details = summary.parentElement as HTMLDetailsElement;
    expect(details.tagName).toBe('DETAILS');
    expect(details.open).toBe(false);
    for (const cls of ['rounded-lg', 'p-3', 'border', 'bg-amber-500/10']) expect(details.className).toContain(cls);
  });

  it('body text is the normal grey in every tone, danger included — colour lives in the box', () => {
    // Never coloured body text.
    for (const tone of ['info', 'warning', 'danger'] as const) {
      cleanup();
      render(<Callout tone={tone} title="Heading">body</Callout>);
      const body = screen.getByText('body');
      expect(body.className, tone).toContain('text-fg-2');
      expect(body.className, tone).not.toMatch(/text-(destructive|red|amber)/);
    }
    cleanup();
  });

  it("a notice's buttons sit INSIDE the box, after the text (at the right)", () => {
    render(
      <Callout tone="danger" title="Couldn't sync" actions={<><button>Show details</button><button>Try again</button></>}>
        body
      </Callout>,
    );
    const box = screen.getByText('body').closest('.rounded-lg') as HTMLElement;
    const retry = screen.getByRole('button', { name: 'Try again' });
    expect(box.contains(retry), 'the action is inside the tinted box').toBe(true);
    // Text first, buttons after it in the same row — i.e. on the right.
    expect(screen.getByText('body').compareDocumentPosition(retry) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect((retry.parentElement as HTMLElement).className).toContain('ml-auto');
    // Same geometry as a callout without buttons.
    for (const cls of ['rounded-lg', 'p-3', 'border', 'bg-destructive/10']) expect(box.className).toContain(cls);
  });

  it('defaults to info', () => {
    render(<Callout>body</Callout>);
    expect(surface().className).toContain('bg-accent/10');
  });

  // Titles are the normal text colour in every tone; colour lives in the box and border.
  it('a title is the normal text colour in every tone, danger included', () => {
    for (const tone of ['info', 'warning', 'danger'] as const) {
      const { unmount } = render(<Callout tone={tone} title={`T-${tone}`}>body</Callout>);
      const title = screen.getByText(`T-${tone}`);
      expect(title.className).toContain('text-fg');
      expect(title.className).not.toMatch(/destructive|red-|amber-/);
      unmount();
    }
  });

  it('an optional title sits above the body', () => {
    render(<Callout tone="warning" title="Before scanning:">Download Tailscale first.</Callout>);
    const title = screen.getByText('Before scanning:');
    const body = screen.getByText('Download Tailscale first.');
    expect(title.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});

// ── Adoption ────────────────────────────────────────────────────────────────


/** A tinted, bordered block, the shape a callout wears. Matches the shape rather than known recipes, which
 *  miss other opacities and tokens. */
// amber-700 / green-400 / red-400 are the app's status colours (globals.css @theme) and must stay listed.
const TINT = /bg-(amber-500|amber-700|accent|destructive|red-500|red-400|green-500|green-400|emerald-500)\/(10|5)\b/g;

/** Tinted blocks that are NOT callouts, counted per file (a count, since a file can hold both). A block
 *  that states something and offers a button to resolve it is a K5 status strip. Keep this file list equal
 *  to the `ignores:` of ast-grep no-hand-rolled-callout-tint, or youcoded-dev's check.sh fails. */
const NOT_CALLOUTS: Record<string, { count: number; why: string }> = {
  'Button.tsx': { count: 1, why: "danger-outline's hover fill — a control's own state" },
  // Kept at 0 to stay in step with that ignores: list and to catch a new hand-rolled tint.
  'ModelPickerPopup.tsx': { count: 0, why: "Fast mode's \u26a0 Billed Per Token box — moved onto <Callout tone=\"warning\"> 2026-09-29" },
  'ThemeShareSheet.tsx': { count: 1, why: 'an <a> styled as a button — it has a hover fill' },
  'AssistantTurnBubble.tsx': { count: 1, why: 'the Plan card in the chat timeline — not a menu surface at all' },
  'SessionContextBanner.tsx': {
    count: 1,
    why: 'the strip above a conversation saying what the assistant started with — the whole row '
      + 'IS the button into the panel (Destin, 2026-09-10), and that panel is the ONLY way in '
      + '(review-5 Q-1 chose "never" for opening by itself), so it is a K5 status strip rather '
      + 'than passive text',
  },
  'ConnectToDesktop.tsx': {
    count: 1,
    why: 'the phone\'s "Connected to X" banner (green, with a Disconnect button — not yet moved onto '
      + '<Callout actions>, outside fix batch 2\'s screens)',
  },
};

/** A tint paired with a border, in either order within one class string (Button.tsx writes `border` first). */
function tintedBlocks(src: string): number {
  const clean = stripComments(src);
  let n = 0;
  for (const m of clean.matchAll(TINT)) {
    const window = clean.slice(Math.max(0, m.index - 150), m.index + 150);
    if (/\bborder\b/.test(window)) n++;
  }
  return n;
}

describe('callout adoption', () => {
  // No new hand-rolled callouts: ast-grep no-hand-rolled-callout-tint.

  it('every exemption still exists and still applies', () => {
    // An exemption must stay true: each file holds EXACTLY `count` tinted blocks, a total ast-grep cannot
    // assert.
    const byName = new Map(inScopeFiles().map((p) => [p.split(/[\\/]/).pop()!, p]));
    for (const [file, { count, why }] of Object.entries(NOT_CALLOUTS)) {
      const abs = byName.get(file);
      expect(abs, `${file} is exempted but no longer in scope — drop it`).toBeTruthy();
      expect(
        tintedBlocks(readSource(abs!)),
        `${file} (${why}) no longer has ${count} — update or drop the exemption`,
      ).toBe(count);
    }
  });
});
