// @vitest-environment jsdom
// "Explore everything" draws one chunk of a big catalog and grows on scroll, and an unrelated re-render
// redraws no visible card.
import React from 'react';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, act, fireEvent, screen, within } from '@testing-library/react';

// Render-count probe: InstallFavoriteCorner is an unmemoized child of the memoized MarketplaceCard, so
// its render count says whether the card re-rendered.
// The real stats provider fetches over HTTP and republishes when it settles, so it is held fixed.
// mpError forces the refresh-failed state while the real provider still loads the list.
const mpError = vi.hoisted(() => ({ registry: null as string | null, skills: null as string | null }));
vi.mock('../src/renderer/state/marketplace-context', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/renderer/state/marketplace-context')>();
  return { ...real, useMarketplace: () => { const mp = real.useMarketplace(); return mpError.registry || mpError.skills ? { ...mp, registryError: mpError.registry, error: mpError.registry ?? mpError.skills } : mp; } };
});
const statsState = vi.hoisted(() => ({ value: { loading: false, plugins: {}, themes: {}, error: null as string | null, refresh: () => {}, applyThumbs: () => {}, ensureLoaded: () => {} } }));
vi.mock('../src/renderer/state/marketplace-stats-context', () => {
  const stats = statsState.value;
  return { MarketplaceStatsProvider: ({ children }: { children: React.ReactNode }) => children, useMarketplaceStats: () => stats };
});
const renders = vi.hoisted(() => ({ corner: 0 }));
vi.mock('../src/renderer/components/marketplace/InstallFavoriteCorner', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/renderer/components/marketplace/InstallFavoriteCorner')>();
  return {
    ...real,
    default: (p: Parameters<typeof real.default>[0]) => { renders.corner++; return real.default(p); },
  };
});

import MarketplaceScreen from '../src/renderer/components/marketplace/MarketplaceScreen';
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';
import { MarketplaceProvider } from '../src/renderer/state/marketplace-context';
import { MarketplaceStatsProvider } from '../src/renderer/state/marketplace-stats-context';
import { AccountProvider } from '../src/renderer/state/account-context';
import { SkillProvider } from '../src/renderer/state/skill-context';
import { installFiringIntersectionObserver } from './helpers/firing-intersection-observer';
import { REVEAL_CHUNK } from '../src/renderer/hooks/use-chunked-reveal';
import { NARROW_VIEWPORT_QUERY } from '../src/renderer/hooks/use-narrow-viewport';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';
import type { SkillEntry } from '../src/shared/types';
import { hideMaker, resetHiddenMakersForTests } from '../src/renderer/state/hidden-makers';
// WHY ArtifactProvider: the screen's band (ScreenBand, decisions "Full-screen titles") holds the
// header's Pages / Projects buttons, which read the artifact store.
import { ArtifactProvider } from '../src/renderer/state/ArtifactContext';
import { initialArtifactState } from '../src/renderer/state/artifact-tracker';

// MarketplaceGrid branches on useNarrowViewport and jsdom has no matchMedia: declare wide.
function declareViewport(narrow: boolean) {
  (window as any).matchMedia = (q: string) => ({
    matches: narrow && q === NARROW_VIEWPORT_QUERY, media: q,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
  });
}

// 300 installable skill entries with no catalog.partOf, so all 300 pass the
// "Explore everything" grouped-view filter (`!s.catalog?.partOf`).
const entries: SkillEntry[] = Array.from({ length: 300 }, (_, i) => ({
  id: `skill-${i}`,
  displayName: `Skill ${i}`,
  description: 'A description long enough to clear the bar for browsing.',
  tagline: 'd',
  author: 'T',
  category: 'productivity',
  prompt: '/x',
  source: 'marketplace',
  type: 'plugin',
  visibility: 'published',
  sourceType: 'url',
  sourceRef: 'https://github.com/o/r.git',
  components: null,
  lifeArea: [],
  tags: [],
}) as any);

// Minimal window.claude stub — same shape as tests/marketplace-not-installable.test.tsx.
function setupWindowClaude() {
  (globalThis as any).window = (globalThis as any).window ?? {};
  (globalThis as any).window.claude = {
    skills: {
      listMarketplace: vi.fn().mockResolvedValue(entries),
      list: vi.fn().mockResolvedValue([]),
      getFavorites: vi.fn().mockResolvedValue([]),
      getFeatured: vi.fn().mockResolvedValue({ hero: [], rails: [] }),
      install: vi.fn().mockResolvedValue({}),
      uninstall: vi.fn().mockResolvedValue({}),
      setFavorite: vi.fn().mockResolvedValue(undefined),
      update: vi.fn().mockResolvedValue({}),
      publish: vi.fn().mockResolvedValue({ prUrl: '' }),
      getChips: vi.fn().mockResolvedValue([]),
      setChips: vi.fn().mockResolvedValue(undefined),
      setOverride: vi.fn().mockResolvedValue(undefined),
      getCuratedDefaults: vi.fn().mockResolvedValue([]),
    },
    marketplace: { getPackages: vi.fn().mockResolvedValue({}) },
    account: {
      signedIn: vi.fn().mockResolvedValue(false),
      user: vi.fn().mockResolvedValue(null),
      start: vi.fn(),
      poll: vi.fn(),
      signOut: vi.fn(),
    },
    marketplaceApi: { install: vi.fn().mockResolvedValue({ ok: true }) },
    theme: {
      list: vi.fn().mockResolvedValue([]),
      marketplace: { list: vi.fn().mockResolvedValue([]), install: vi.fn(), uninstall: vi.fn(), update: vi.fn() },
    },
    appearance: { getFavoriteThemes: vi.fn().mockResolvedValue([]) },
  };
}

async function renderScreen() {
  let result: ReturnType<typeof render> | undefined;
  await act(async () => {
    result = render(<Tree />);
  });
  return result!;
}

// The exact provider tree renderScreen() mounts — reused by `rerender()` below
// so React reconciles (same element types at every position = an update, not
// a remount) instead of tearing down and refetching the catalog.
function Tree() {
  return (
    <AccountProvider pollIntervalMs={10}>
      <SkillProvider>
        <MarketplaceProvider>
          <MarketplaceStatsProvider>
            <ArtifactProvider value={{ state: initialArtifactState, dispatch: () => {} }}><MarketplaceScreen onExit={() => {}} settingsOpen={false} onToggleSettings={() => {}} /></ArtifactProvider>
          </MarketplaceStatsProvider>
        </MarketplaceProvider>
      </SkillProvider>
    </AccountProvider>
  );
}

const cards = (c: HTMLElement) => c.querySelectorAll('[data-marketplace-card]').length;

describe('MarketplaceScreen', () => {
  let io: ReturnType<typeof installFiringIntersectionObserver>;
  beforeEach(() => {
    declareViewport(false);
    setupWindowClaude();
    renders.corner = 0;
    statsState.value.error = null;
    mpError.registry = null; mpError.skills = null;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    io = installFiringIntersectionObserver();
  });
  afterEach(() => {
    cleanup();
    io.restore();
    vi.restoreAllMocks();
  });

  // Report → "Hide everything from <maker>" (ReportItemButton.tsx): the maker's items leave the lists, and a line under
  // the search bar offers them back.
  it('leaves out a hidden maker\'s items and offers them back from the Hidden makers button at the bottom', async () => {
    resetHiddenMakersForTests();
    hideMaker('T');
    try {
      const { container, getByRole } = await renderScreen();
      expect(cards(container)).toBe(0);
      await act(async () => { fireEvent.click(getByRole('button', { name: 'Hidden makers (1)' })); });
      await act(async () => { fireEvent.click(getByRole('button', { name: 'Show items from T again' })); });
      expect(cards(container)).toBeGreaterThan(0);
    } finally { resetHiddenMakersForTests(); }
  });

  // "16 more" once counted coding items that stay behind "Show everything" and added only 10.
  it('promises on Include coding exactly as many results as pressing it adds', async () => {
    const coding = (i: number, listed: boolean) => ({ ...entries[0], id: `code-${i}`, displayName: `Code ${i}`, audience: 'developer',
      description: listed ? 'A description long enough to clear the bar for browsing.' : 'short' });
    (window as any).claude.skills.listMarketplace.mockResolvedValue([...entries.slice(0, 3), coding(0, true), coding(1, true), coding(2, false)]);
    await renderScreen();
    await act(async () => { fireEvent.click(screen.getByRole('tab', { name: /^Plugins/ })); });
    expect(screen.getByText('3 results')).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Include coding (2 more)' })); });
    expect(screen.getByText('5 results')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Show everything (1 more)' })).toBeTruthy();
  });

  // Its only coding matches are below the bar: no number to promise, but still a way to them.
  it('keeps Include coding, without a number, when every hidden coding item is below the bar', async () => {
    (window as any).claude.skills.listMarketplace.mockResolvedValue([...entries.slice(0, 3),
      { ...entries[0], id: 'code-0', displayName: 'Code 0', audience: 'developer', description: 'short' }]);
    await renderScreen();
    await act(async () => { fireEvent.click(screen.getByRole('tab', { name: /^Plugins/ })); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Include coding' })); });
    expect(screen.getByRole('button', { name: 'Show everything (1 more)' })).toBeTruthy();
  });

  it('points a search for the Codex program to Other agents', async () => {
    (window as any).claude.capabilities = DESKTOP_WINDOW_CAPABILITIES;
    const { getByRole, getByText } = await renderScreen();
    await act(async () => { fireEvent.change(getByRole('textbox'), { target: { value: 'Codex' } }); });
    expect(getByText('Looking for the Codex program? Your assistant can hand it tasks.')).toBeTruthy();
  });

  // Built-in themes alone are not a catalog: "All 6 / Themes 6" above an empty page is a count of nothing.
  it('shows no counts above an offline page that has nothing to list', async () => {
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false);
    (window as any).claude.skills.listMarketplace.mockResolvedValue([]);
    (window as any).claude.theme.marketplace.list.mockResolvedValue([{ slug: 'midnight', name: 'Midnight', isBuiltin: true }]);
    await renderScreen();
    expect(screen.getByText('Nothing is saved to browse offline yet.')).toBeTruthy();
    expect(screen.getByRole('tab', { name: /^Themes/ }).textContent).toBe('Themes');
    expect(screen.getByRole('tab', { name: /^All/ }).textContent).toBe('All');
  });

  // Card #134: failed community totals hid every install/like chip with no word; one notice says so.
  it('says when the install and like counts could not load, with Try again', async () => {
    statsState.value.error = 'HTTP 503';
    const { container, getByText } = await renderScreen();
    expect(getByText(/Couldn't load the install and like counts/)).toBeTruthy();
    expect(Array.from(container.querySelectorAll('button')).some((b) => b.textContent === 'Try again')).toBe(true);
  });

  // A failed refresh over an older list is a thin notice; the list stays usable.
  it('says a refresh failed while the older list stays on screen, with Try again', async () => {
    mpError.registry = 'timed out';
    const { container, getByText } = await renderScreen();
    expect(getByText("Couldn't refresh the marketplace, so this list may be out of date.")).toBeTruthy();
    expect(Array.from(container.querySelectorAll('button')).some((b) => b.textContent === 'Try again')).toBe(true);
    expect(cards(container)).toBeGreaterThan(0); // the list is still there and usable
  });

  it('shows no refresh strip when only the INSTALLED skills failed to load (that is not the marketplace)', async () => {
    mpError.skills = 'could not read installed skills';
    const { queryByText } = await renderScreen();
    expect(queryByText(/Couldn't refresh the marketplace/)).toBeNull();
  });

  it('is one thin line: the sentence and Try again, no Details row, the raw reason logged instead', async () => {
    mpError.registry = 'ECONNRESET 10.0.0.1';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { getByText, queryByText, container } = await renderScreen();
    expect(getByText("Couldn't refresh the marketplace, so this list may be out of date.")).toBeTruthy();
    expect(queryByText(/ECONNRESET/)).toBeNull();                                   // not shown
    expect(queryByText('Details')).toBeNull();                                      // no Details row
    expect(Array.from(container.querySelectorAll('button')).some((b) => b.textContent === 'Try again')).toBe(true);
    expect(warn.mock.calls.some((c) => String(c.join(' ')).includes('ECONNRESET'))).toBe(true); // kept in the log
  });

  it('shows no refresh notice when the refresh did not fail', async () => {
    const { queryByText } = await renderScreen();
    expect(queryByText(/Couldn't refresh the marketplace/)).toBeNull();
  });

  it('shows no notice while the counts are fine', async () => {
    const { queryByText } = await renderScreen();
    expect(queryByText(/Couldn't load the install and like counts/)).toBeNull();
  });

  // The grid starts below the featured rows, so its first draw is small: a full chunk here was built on every open.
  it('draws 8 of the Explore-everything grid for 300 entries, and a full chunk more on scroll', async () => {
    const { container } = await renderScreen();
    expect(cards(container)).toBe(8);
    act(() => io.fireAll());
    expect(cards(container)).toBe(8 + REVEAL_CHUNK);
  });

  // A stable `item` identity is what lets MarketplaceCard's memo skip cards (an item built fresh in .map()
  // redrew all of them). rerender() updates the same tree with no data change. Not covered: a marketplace
  // context change still re-renders every card, because each one consumes the context.
  it('does not redraw visible explore cards on an unrelated MarketplaceScreen re-render', async () => {
    const { container, rerender } = await renderScreen();
    expect(cards(container)).toBe(8);
    const first = renders.corner;
    expect(first).toBe(8); // one InstallFavoriteCorner render per visible card, no double pass

    await act(async () => {
      rerender(<Tree />);
    });

    expect(renders.corner).toBe(first);
    expect(cards(container)).toBe(8);
  });
});

describe('Escape on the marketplace', () => {
  beforeEach(() => { declareViewport(false); setupWindowClaude(); vi.spyOn(console, 'warn').mockImplementation(() => {}); installFiringIntersectionObserver(); });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  const mount = async (onExit: () => void, initialTypeChip?: 'theme') => {
    await act(async () => {
      render(
        <EscCloseProvider><AccountProvider pollIntervalMs={10}><SkillProvider><MarketplaceProvider><MarketplaceStatsProvider>
          <ArtifactProvider value={{ state: initialArtifactState, dispatch: () => {} }}>
            <MarketplaceScreen onExit={onExit} settingsOpen={false} onToggleSettings={() => {}} initialTypeChip={initialTypeChip} />
          </ArtifactProvider>
        </MarketplaceStatsProvider></MarketplaceProvider></SkillProvider></AccountProvider></EscCloseProvider>,
      );
    });
  };
  const search = () => document.querySelector('input[aria-label="Search the marketplace"]') as HTMLInputElement;
  const escape = () => act(() => { fireEvent.keyDown(window, { key: 'Escape' }); });

  it('clears a typed search first, and leaves on the next press', async () => {
    const onExit = vi.fn();
    await mount(onExit);
    fireEvent.change(search(), { target: { value: 'skill' } });
    await escape();
    expect(search().value).toBe('');
    expect(onExit).not.toHaveBeenCalled();
    await escape();
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it('leaves at once from the kind the screen was opened on, and returns to it after a search', async () => {
    const onExit = vi.fn();
    await mount(onExit, 'theme');
    fireEvent.change(search(), { target: { value: 'x' } });
    await escape();
    expect(search().value).toBe('');
    expect(onExit).not.toHaveBeenCalled();
    await escape();
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  // The filter sheet opens before any filter is picked, so the screen's layer must not jump above it.
  it('closes the phone filter sheet before clearing what was picked in it', async () => {
    declareViewport(true);
    const onExit = vi.fn();
    await mount(onExit);
    fireEvent.click(screen.getByRole('button', { name: 'Filters' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: /Themes/ }));
    await escape();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(onExit).not.toHaveBeenCalled();
    await escape();
    expect(onExit).not.toHaveBeenCalled();
    await escape();
    expect(onExit).toHaveBeenCalledTimes(1);
  });
});
