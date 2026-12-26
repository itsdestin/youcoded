// @vitest-environment jsdom
/**
 * The Library never calls a load it could not finish "nothing installed": the lists start [] and stay [] when
 * marketplace-context's fetch fails, so the screen must check `loading` and `error`.
 * library-empty-state.test.tsx pins the REAL empty state.
 */
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, act, screen, fireEvent } from '@testing-library/react';
import LibraryScreen from '../src/renderer/components/library/LibraryScreen';
import { MarketplaceProvider } from '../src/renderer/state/marketplace-context';
import { MarketplaceStatsProvider } from '../src/renderer/state/marketplace-stats-context';
import { SkillProvider } from '../src/renderer/state/skill-context';
// WHY ArtifactProvider: the screen's band (ScreenBand, decisions "Full-screen titles") holds the
// header's Pages / Projects buttons, which read the artifact store.
import { ArtifactProvider } from '../src/renderer/state/ArtifactContext';
import { initialArtifactState } from '../src/renderer/state/artifact-tracker';

// `skills.list` is one of the calls inside fetchAll's Promise.all that has no catch of
// its own, so its rejection is exactly the failure that leaves the lists empty.
function setupWindowClaude(list: (...args: unknown[]) => Promise<unknown>) {
  (window as any).claude = {
    skills: {
      listMarketplace: vi.fn().mockResolvedValue([]),
      list: vi.fn(list),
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
    account: { signedIn: vi.fn().mockResolvedValue(false) },
    marketplaceApi: { install: vi.fn().mockResolvedValue({ ok: true }) },
    theme: {
      marketplace: {
        list: vi.fn().mockResolvedValue([]),
        install: vi.fn().mockResolvedValue(undefined),
        uninstall: vi.fn().mockResolvedValue(undefined),
        update: vi.fn().mockResolvedValue({ ok: true }),
      },
    },
    appearance: {
      getFavoriteThemes: vi.fn().mockResolvedValue([]),
      favoriteTheme: vi.fn().mockResolvedValue(undefined),
    },
  };
  return (window as any).claude.skills.list as ReturnType<typeof vi.fn>;
}

async function renderLibrary() {
  await act(async () => {
    render(
      <SkillProvider>
        <MarketplaceProvider>
          <MarketplaceStatsProvider>
            <ArtifactProvider value={{ state: initialArtifactState, dispatch: () => {} }}><LibraryScreen onExit={() => {}} settingsOpen={false} onToggleSettings={() => {}} onOpenMarketplace={() => {}} /></ArtifactProvider>
          </MarketplaceStatsProvider>
        </MarketplaceProvider>
      </SkillProvider>,
    );
  });
}

const FAILURE = new Error("Error invoking remote method 'skills:list': Error: EACCES: permission denied, open '/home/me/.claude/plugins/installed_plugins.json'");

describe('LibraryScreen — a load that did not finish is not "nothing installed"', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    delete (window as any).claude;
  });

  it('a failed load says it could not load, with Retry, instead of "Nothing installed yet."', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const list = setupWindowClaude(() => Promise.reject(FAILURE));
    await renderLibrary();

    expect(await screen.findByText(/couldn.t load/i)).toBeInTheDocument();
    expect(screen.queryByText('Nothing installed yet.')).toBeNull();
    expect(screen.queryByText(/Error invoking remote method/)).toBeNull();

    // Retry really reloads: once the list answers (empty, this time), the true empty
    // state is allowed to appear.
    list.mockResolvedValue([]);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
    expect(await screen.findByText('Nothing installed yet.')).toBeInTheDocument();
  });

  it('the Themes tab does not say "No themes installed yet." after a failed load', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    setupWindowClaude(() => Promise.reject(FAILURE));
    await renderLibrary();
    await act(async () => { fireEvent.click(screen.getByRole('tab', { name: /themes/i })); });

    expect(await screen.findByText(/couldn.t load/i)).toBeInTheDocument();
    expect(screen.queryByText('No themes installed yet.')).toBeNull();
  });

  it('a THEME list that failed on its own does not say "No themes installed yet." (code review F4)', async () => {
    setupWindowClaude(() => Promise.resolve([]));
    (window as any).claude.theme.marketplace.list = vi.fn().mockRejectedValue(new Error('theme registry unreachable'));
    await renderLibrary();

    // The plugins half loaded fine, so its true empty state still shows.
    expect(await screen.findByText('Nothing installed yet.')).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('tab', { name: /themes/i })); });

    // The themes half failed to load: a notice with a retry shows instead of the empty state.
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(screen.queryByText('No themes installed yet.')).toBeNull();
  });

  it('a load still running says it is loading, not "Nothing installed yet."', async () => {
    setupWindowClaude(() => new Promise(() => {}));
    await renderLibrary();

    expect(await screen.findByText(/loading/i)).toBeInTheDocument();
    expect(screen.queryByText('Nothing installed yet.')).toBeNull();
  });

  // A failed update check must say so, not read as "everything is up to date".
  it('a failed update check says so plainly, with the reason under Details, Report bug, and Try again', async () => {
    setupWindowClaude(() => Promise.resolve([]));
    const getPackages = vi.fn()
      .mockRejectedValueOnce(new Error('update service unreachable'))
      .mockResolvedValue({});
    (window as any).claude.marketplace.getPackages = getPackages;
    await renderLibrary();

    // The failed check says so, with the reason kept under Details and a way to report it.
    expect(await screen.findByRole('button', { name: 'Report bug' })).toBeInTheDocument();
    expect(screen.queryByText(/update service unreachable/)).toBeNull();
    await act(async () => { fireEvent.click(screen.getByText('Details')); });
    expect(screen.getByText(/update service unreachable/)).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
    expect(screen.queryByText(/update service unreachable/)).toBeNull();
    expect(getPackages).toHaveBeenCalledTimes(2);
  });
});
