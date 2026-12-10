// @vitest-environment jsdom
//
// Pins P-6 (Destin, 2026-08-27): the welcome screen ("No active session")
// wears the app's BARE frame — the same header bar as a session, holding only
// what works without a session: the Settings gear, the Projects button and the
// window controls. Nothing session-scoped (session strip, chat/terminal
// toggle, Session files, Games, the ||| overflow menu) may appear there.
//
// The gear must be byte-identical to the session header's, so it lives in ONE
// component in HeaderBar.tsx. (Where App.tsx places this header, and the
// "one gear" count, were source-text pins here; Plan B removed them on
// 2026-09-16 — they asserted source layout, not behaviour.)
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { BareHeaderBar } from '../src/renderer/components/HeaderBar';
import { ArtifactContext } from '../src/renderer/state/ArtifactContext';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';

// jsdom has no matchMedia; useNarrowViewport (via the header's children) reads
// it. `matches` is the narrow/wide switch for the tests below.
function stubViewport(narrow: boolean) {
  (window as any).matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: narrow,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
}

function renderBare(props: Partial<React.ComponentProps<typeof BareHeaderBar>> = {}, dispatch = vi.fn()) {
  const value = { state: { sessionArtifacts: {}, drawerOpenBySession: {} } as any, dispatch };
  return {
    dispatch,
    ...render(
      <ArtifactContext.Provider value={value as any}>
        <BareHeaderBar settingsOpen={false} onToggleSettings={vi.fn()} {...props} />
      </ArtifactContext.Provider>,
    ),
  };
}

describe('BareHeaderBar (welcome screen frame)', () => {
  beforeEach(() => { cleanup(); stubViewport(false); });
  afterEach(() => { delete (window as any).claude; });

  it('renders the Settings gear and the Projects button', () => {
    renderBare();
    expect(screen.getByLabelText('Settings')).toBeTruthy();
    expect(screen.getByLabelText('Open projects')).toBeTruthy();
  });

  it('renders nothing session-scoped: no session strip, view toggle, files, game or ||| menu', () => {
    const { container } = renderBare();
    expect(container.querySelector('.session-strip')).toBeNull();
    expect(screen.queryByLabelText('Chat')).toBeNull();
    expect(screen.queryByLabelText('Terminal')).toBeNull();
    expect(screen.queryByLabelText('Session files')).toBeNull();
    // Renamed from 'Connect 4' with the arcade (§4.1) — the button now opens a
    // four-game pane, so it names the pane.
    expect(screen.queryByLabelText('Games')).toBeNull();
    expect(screen.queryByLabelText('Open menu')).toBeNull();
  });

  it('keeps the header-bar class so the window stays draggable and the CSS no-drag rules apply', () => {
    // WHY kept: globals.css only excludes buttons inside .header-bar from the drag region (CSS-to-TSX coupling).
    const { container } = renderBare();
    const bar = container.querySelector('.header-bar');
    expect(bar).toBeTruthy();
    expect(bar!.querySelectorAll('button').length).toBeGreaterThanOrEqual(2);
  });

  it('wires the gear to onToggleSettings and Projects to PROJECT_VIEW_OPENED', () => {
    const onToggleSettings = vi.fn();
    const { dispatch } = renderBare({ onToggleSettings });
    fireEvent.click(screen.getByLabelText('Settings'));
    expect(onToggleSettings).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByLabelText('Open projects'));
    expect(dispatch).toHaveBeenCalledWith({ type: 'PROJECT_VIEW_OPENED' });
  });

  it('shows the settings badges like the session header: a plain badge appears, and a danger badge overrides it', () => {
    const { container, rerender } = renderBare();
    const none = container.innerHTML;
    rerender(
      <ArtifactContext.Provider value={{ state: { sessionArtifacts: {}, drawerOpenBySession: {} } as any, dispatch: vi.fn() } as any}>
        <BareHeaderBar settingsOpen={false} onToggleSettings={vi.fn()} settingsBadge />
      </ArtifactContext.Provider>,
    );
    const info = container.innerHTML;
    rerender(
      <ArtifactContext.Provider value={{ state: { sessionArtifacts: {}, drawerOpenBySession: {} } as any, dispatch: vi.fn() } as any}>
        <BareHeaderBar settingsOpen={false} onToggleSettings={vi.fn()} settingsBadge settingsDangerBadge />
      </ArtifactContext.Provider>,
    );
    const danger = container.innerHTML;
    // WHY kept: danger must take priority over the plain badge, so the three states all look different.
    expect(new Set([none, info, danger]).size).toBe(3);
    // Priority: the danger state still shows ONE badge dot (it replaces the plain one, not stacks on it).
    const dots = (html: string) => (new DOMParser().parseFromString(html, 'text/html').querySelectorAll('span.rounded-full').length);
    expect([dots(none), dots(info), dots(danger)]).toEqual([0, 1, 1]);
  });

  it('on a narrow viewport still shows gear + Projects directly (no session-scoped ||| menu)', () => {
    stubViewport(true);
    renderBare();
    expect(screen.getByLabelText('Settings')).toBeTruthy();
    expect(screen.getByLabelText('Open projects')).toBeTruthy();
    expect(screen.queryByLabelText('Open menu')).toBeNull();
  });

  it('renders minimize / maximize / close when the window bridge exists (Windows/Linux)', () => {
    // showCaptionButtons is "desktop and not macOS" — jsdom's navigator.platform
    // is not Mac and __PLATFORM__ is unset (electron), so the gate is open; the
    // buttons themselves only render when window.claude.window is present.
    const win = { minimize: vi.fn(), maximize: vi.fn(), close: vi.fn() };
    (window as any).claude = { window: win, capabilities: DESKTOP_WINDOW_CAPABILITIES };
    renderBare();
    fireEvent.click(screen.getByLabelText('Minimize'));
    fireEvent.click(screen.getByLabelText('Maximize'));
    fireEvent.click(screen.getByLabelText('Close'));
    expect(win.minimize).toHaveBeenCalledTimes(1);
    expect(win.maximize).toHaveBeenCalledTimes(1);
    expect(win.close).toHaveBeenCalledTimes(1);
  });

  it('renders NO caption buttons on Android even when the bridge exposes window (workbench ?platform=android)', () => {
    // Pins the render-time isAndroid() gate in CaptionButtons: the import-time
    // showCaptionButtons is already true here (jsdom, __PLATFORM__ unset at import),
    // so without that gate the buttons would paint on a phone whose bridge
    // happens to carry window.* (the workbench's does — window.getId).
    (window as any).__PLATFORM__ = 'android';
    (window as any).claude = { window: { minimize: vi.fn(), maximize: vi.fn(), close: vi.fn() } };
    try {
      renderBare();
      expect(screen.queryByLabelText('Minimize')).toBeNull();
      expect(screen.queryByLabelText('Close')).toBeNull();
    } finally { delete (window as any).__PLATFORM__; }
  });
});

