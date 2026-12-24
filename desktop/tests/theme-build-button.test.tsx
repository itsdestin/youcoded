// @vitest-environment jsdom
// "Build new theme with Claude" runs in the current session as a routed COMMAND, so the
// slash dispatcher drives native sessions too (guardedPtySend refuses them silently).
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import React from 'react';
import { MarketplaceProvider } from '../src/renderer/state/marketplace-context';
import { SkillProvider } from '../src/renderer/state/skill-context';
import ThemeScreen from '../src/renderer/components/ThemeScreen';
import { ThemeProvider } from '../src/renderer/state/theme-context';
import midnight from '../src/renderer/themes/builtin/midnight.json';

beforeEach(() => {
  // jsdom has no ResizeObserver; ThemeScreen's layout hooks construct one.
  (globalThis as any).ResizeObserver ??= class {
    observe() {} unobserve() {} disconnect() {}
  };
  (window as any).claude = {
    skills: {
      list: vi.fn(async () => []), listMarketplace: vi.fn(async () => []),
      getFavorites: vi.fn(async () => []), getChips: vi.fn(async () => []),
      getCuratedDefaults: vi.fn(async () => []), getFeatured: vi.fn(async () => ({ hero: [], rails: [] })),
      install: vi.fn(async () => {}), uninstall: vi.fn(async () => {}), setFavorite: vi.fn(async () => {}),
    },
    commands: { list: vi.fn(async () => []) },
    marketplace: { getPackages: vi.fn(async () => ({})) },
    account: { signedIn: vi.fn(async () => false) },
    marketplaceApi: { install: vi.fn(async () => ({ ok: true, value: {} })) },
    theme: { marketplace: { list: vi.fn(async () => []), install: vi.fn(async () => {}), uninstall: vi.fn(async () => {}) } },
    appearance: { getFavoriteThemes: vi.fn(async () => []), favoriteTheme: vi.fn(async () => {}) },
  };
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function renderScreen(props: Partial<React.ComponentProps<typeof ThemeScreen>>) {
  return render(
    <SkillProvider>
      <MarketplaceProvider>
        // WHY defaults: onClose and showInfo are required Props; the old call left showInfo unset (falsy), so false keeps behaviour.
        <ThemeScreen {...props} onClose={props.onClose ?? (() => {})} showInfo={props.showInfo ?? false} />
      </MarketplaceProvider>
    </SkillProvider>,
  );
}

describe('ThemeScreen build button', () => {
  it('routes a COMMAND rather than raw PTY text', () => {
    const onRunCommand = vi.fn();
    const onSendInput = vi.fn();
    renderScreen({ onRunCommand, onSendInput });
    fireEvent.click(screen.getByText(/Build New Theme/i));
    expect(onRunCommand).toHaveBeenCalledWith('/theme-builder');
    // The raw-PTY path must NOT also fire — that is the one native sessions drop.
    expect(onSendInput).not.toHaveBeenCalled();
  });

  it('falls back to onSendInput only when no command handler is wired', () => {
    const onSendInput = vi.fn();
    renderScreen({ onSendInput });
    fireEvent.click(screen.getByText(/Build New Theme/i));
    expect(onSendInput).toHaveBeenCalledWith('/theme-builder ');
  });

  // Containing the wheel here left 'Text size', below the box, out of reach at large text.
  it('hands the wheel on to the popup at the end of the themes box', () => {
    renderScreen({});
    expect(screen.getByLabelText('Favorited themes').className).not.toContain('overscroll-contain');
  });

  it('still closes the screen either way', () => {
    const onClose = vi.fn();
    renderScreen({ onClose, onRunCommand: vi.fn() });
    fireEvent.click(screen.getByText(/Build New Theme/i));
    expect(onClose).toHaveBeenCalled();
  });
});

// A theme whose file cannot be read used to vanish from the grid with nothing said.
describe('ThemeScreen unreadable theme', () => {
  it('names the theme, keeps the reason under Details, and Try again reads it again', async () => {
    let broken = true;
    const claude = (window as any).claude;
    claude.theme.list = vi.fn(async () => ['sea-glass']);
    claude.theme.readFile = vi.fn(async () => (broken ? '{ half a file' : JSON.stringify({ ...midnight, slug: 'sea-glass', name: 'Sea Glass' })));
    claude.appearance.get = vi.fn(async () => null);
    render(
      <ThemeProvider>
        <SkillProvider>
          <MarketplaceProvider>
            <ThemeScreen onClose={() => {}} showInfo={false} />
          </MarketplaceProvider>
        </SkillProvider>
      </ThemeProvider>,
    );
    expect(await screen.findByText("'sea-glass' couldn't be read")).toBeTruthy();
    expect(screen.getByText('Details')).toBeTruthy();
    broken = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(screen.queryByText("'sea-glass' couldn't be read")).toBeNull());
  });
});

