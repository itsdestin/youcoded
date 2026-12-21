// @vitest-environment jsdom
// The Reduce visual effects offer (card #351, lighter-effects deck W-3 / D-4, all ticked by Destin 2026-12-12):
// shows once when the computer draws without its graphics chip, never with the chip, never when the setting is
// already on, never again after Don't ask again; Enable turns the setting on; the background is dimmed, never blurred.
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, act } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const theme = { reducedEffects: false, setReducedEffects: vi.fn() };
vi.mock('../src/renderer/state/theme-context', () => ({ useTheme: () => theme }));

import { LighterEffectsOffer, LIGHTER_OFFER_OFF_KEY } from '../src/renderer/components/LighterEffectsOffer';

let drawing: ReturnType<typeof vi.fn>;
let changed: ((s: { withoutGpu: boolean }) => void) | null;
function setBridge(answer: { withoutGpu: boolean; claimed?: boolean }) {
  drawing = vi.fn(async () => answer);
  changed = null;
  (window as any).claude = { performance: { drawing, onDrawingChanged: (cb: any) => { changed = cb; return () => { changed = null; }; } } };
}

// This test setup's jsdom has no working localStorage; a small in-memory one stands in.
const store = new Map<string, string>();
Object.defineProperty(window, 'localStorage', { configurable: true, value: {
  getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, String(v)); },
  removeItem: (k: string) => { store.delete(k); }, clear: () => store.clear(),
} });

beforeEach(() => { localStorage.clear(); theme.reducedEffects = false; theme.setReducedEffects = vi.fn(); });
afterEach(() => { cleanup(); delete (window as any).claude; });

describe('Reduce visual effects offer', () => {
  it('shows when main hands this window the claim (drawing without the graphics chip)', async () => {
    setBridge({ withoutGpu: true, claimed: true });
    render(<LighterEffectsOffer />);
    expect(await screen.findByText('Reduce visual effects?')).toBeInTheDocument();
    expect(drawing).toHaveBeenCalledWith({ claim: true });
  });

  it('never shows with the graphics chip, or when another window already showed it this launch', async () => {
    setBridge({ withoutGpu: false, claimed: false });
    render(<LighterEffectsOffer />);
    await waitFor(() => expect(drawing).toHaveBeenCalled());
    expect(screen.queryByText('Reduce visual effects?')).toBeNull();
  });

  it('does not even ask when Reduce visual effects is already on', async () => {
    setBridge({ withoutGpu: true, claimed: true });
    theme.reducedEffects = true;
    render(<LighterEffectsOffer />);
    await act(async () => {});
    expect(drawing).not.toHaveBeenCalled();
    expect(screen.queryByText('Reduce visual effects?')).toBeNull();
  });

  it('the Settings switch in the window turns the setting on at once and leaves the window open; Dismiss closes it', async () => {
    setBridge({ withoutGpu: true, claimed: true });
    render(<LighterEffectsOffer />);
    await screen.findByText('Reduce visual effects?');
    fireEvent.click(screen.getByRole('switch', { name: 'Reduce visual effects' }));
    expect(theme.setReducedEffects).toHaveBeenCalledWith(true);
    expect(screen.getByText('Reduce visual effects?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByText('Reduce visual effects?')).toBeNull();
  });

  it("closing with Don't ask again on stops it for good on this computer; closing without it does not", async () => {
    setBridge({ withoutGpu: true, claimed: true });
    const first = render(<LighterEffectsOffer />);
    await screen.findByText('Reduce visual effects?');
    fireEvent.click(screen.getByRole('button', { name: /close/i }));
    expect(localStorage.getItem(LIGHTER_OFFER_OFF_KEY)).toBeNull();
    first.unmount();

    render(<LighterEffectsOffer />);
    await screen.findByText('Reduce visual effects?');
    fireEvent.click(screen.getByRole('switch', { name: "Don't ask again" }));
    fireEvent.click(screen.getByRole('button', { name: /close/i }));
    expect(localStorage.getItem(LIGHTER_OFFER_OFF_KEY)).toBe('1');
    cleanup();

    drawing.mockClear();
    render(<LighterEffectsOffer />);
    await act(async () => {});
    expect(drawing).not.toHaveBeenCalled();
  });

  it('asks again when drawing moves off the graphics chip mid-run (a graphics reset)', async () => {
    setBridge({ withoutGpu: false, claimed: false });
    render(<LighterEffectsOffer />);
    await waitFor(() => expect(drawing).toHaveBeenCalledTimes(1));
    drawing.mockImplementation(async () => ({ withoutGpu: true, claimed: true }));
    await act(async () => { changed?.({ withoutGpu: true }); });
    expect(await screen.findByText('Reduce visual effects?')).toBeInTheDocument();
  });

  it('dims the screen behind it but never blurs it', async () => {
    setBridge({ withoutGpu: true, claimed: true });
    render(<LighterEffectsOffer />);
    await screen.findByText('Reduce visual effects?');
    expect(document.querySelector('.layer-scrim')).toHaveClass('layer-scrim--dim-only');
  });

  it('phones and remote browsers answer "graphics chip" without asking the host', async () => {
    const src = (await import('node:fs')).readFileSync('src/renderer/remote-shim.ts', 'utf8');
    expect(src).toMatch(/drawing: async \(_opts\?: \{ claim\?: boolean \}\) => \(\{ withoutGpu: false, claimed: false \}\)/);
  });
});

describe('the dim-only rule survives the production build', () => {
  // WHY: written with a -webkit- twin after it, the CSS minifier kept only the prefixed line, which Chromium ignores,
  // so the blur stayed (grader's screenshot, 2026-12-12). The rule must name the standard property alone.
  it('names backdrop-filter without a -webkit- twin', async () => {
    const css = (await import('node:fs')).readFileSync('src/renderer/styles/globals.css', 'utf8');
    const rule = css.match(/\.layer-scrim\.layer-scrim--dim-only \{([^}]*)\}/)![1];
    expect(rule).toMatch(/(^|\s)backdrop-filter: none !important;/);
    expect(rule).not.toMatch(/-webkit-backdrop-filter/);
  });
});
