// @vitest-environment jsdom
// Browsing the marketplace: installing, removing and updating plugins and themes
// through the real MarketplaceProvider + SkillProvider, and what the card and the
// footer strip tell the person. (marketplace-context-fetch-on-demand.test.tsx stays
// separate: it replaces theme-context with a file-wide vi.mock, which this file uses for real.)
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, act, screen, fireEvent } from '@testing-library/react';
import MarketplaceCard from '../src/renderer/components/marketplace/MarketplaceCard';
import InstallingFooterStrip from '../src/renderer/components/marketplace/InstallingFooterStrip';
import { MarketplaceProvider, installTrackingKey, useMarketplace } from '../src/renderer/state/marketplace-context';
import { MarketplaceStatsProvider, __resetStatsCacheForTests } from '../src/renderer/state/marketplace-stats-context';
import { SkillProvider } from '../src/renderer/state/skill-context';
import type { SkillEntry } from '../src/shared/types';
import { themeFingerprint } from '../src/shared/theme-fingerprint';

const originalFetch = globalThis.fetch;
let packages: Record<string, any> = {};
let entries: any[] = [];
let themes: any[] = [];
let listCalls = 0;
let listFails = false;
let mp!: ReturnType<typeof useMarketplace>;

/** The whole preload bridge the marketplace screens touch; each case overrides only what it cares about. */
function makeClaude(over: { skills?: Record<string, any>; theme?: Record<string, any>; signedIn?: boolean; telemetryReject?: boolean } = {}) {
  const ok = (v: unknown) => vi.fn().mockResolvedValue(v);
  const claude = {
    skills: {
      // Every skills.list is counted: after a mutation exactly one more means SkillContext refreshed.
      list: vi.fn(async () => { listCalls++; if (listFails) throw new Error('list unavailable'); return []; }),
      listMarketplace: vi.fn(async () => entries),
      getFavorites: ok([]), getChips: ok([]), getCuratedDefaults: ok([]), getFeatured: ok({ hero: [], rails: [] }),
      install: ok({ status: 'installed', type: 'plugin' }), uninstall: ok({ type: 'plugin' }), update: ok({ ok: true }),
      setFavorite: ok(undefined), setChips: ok(undefined), setOverride: ok(undefined), publish: ok({ prUrl: '' }),
      ...over.skills,
    },
    commands: { list: ok([]) },
    marketplace: { getPackages: vi.fn(async () => packages) },
    account: { signedIn: ok(over.signedIn ?? false) },
    marketplaceApi: { install: over.telemetryReject ? vi.fn().mockRejectedValue(new Error('Worker down')) : ok({ ok: true }) },
    theme: {
      marketplace: {
        list: vi.fn(async () => themes), install: ok({ status: 'installed' }), uninstall: ok(undefined), update: ok({ ok: true }),
        ...over.theme,
      },
    },
    appearance: { getFavoriteThemes: ok([]), favoriteTheme: ok(undefined) },
  };
  (globalThis as any).window.claude = claude;
  return claude;
}

function Probe() { mp = useMarketplace(); return null; }

async function mountProbe(withStats = false, ui: React.ReactNode = <Probe />) {
  await act(async () => {
    render(
      <SkillProvider><MarketplaceProvider>
        {withStats ? <MarketplaceStatsProvider>{ui}</MarketplaceStatsProvider> : ui}
      </MarketplaceProvider></SkillProvider>,
    );
  });
}

beforeEach(() => {
  (globalThis as any).window = (globalThis as any).window ?? {};
  packages = {}; entries = []; themes = []; listCalls = 0; listFails = false;
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  globalThis.fetch = originalFetch;
  __resetStatsCacheForTests();
  delete (window as any).claude;
});

const sampleSkill = {
  id: 'sample-skill', displayName: 'Sample Skill', description: 'A sample', tagline: 'Quick description', author: 'Tester',
  category: 'productivity', prompt: '/sample', source: 'marketplace', type: 'plugin', visibility: 'published',
  sourceType: 'url', sourceRef: 'https://github.com/o/r.git', components: null, lifeArea: [], tags: [],
} as unknown as SkillEntry;

describe('installing from a card', () => {
  it('a plugin card shows it is installing while the install is in flight, and the context marks the key the readers look up', async () => {
    let releaseSkill!: () => void;
    let releaseTheme!: () => void;
    makeClaude({
      skills: { install: vi.fn(() => new Promise<any>(r => { releaseSkill = () => r({ status: 'installed', type: 'plugin' }); })) },
      theme: { install: vi.fn(() => new Promise<any>(r => { releaseTheme = () => r({ status: 'installed' }); })) },
    });
    await mountProbe(true, <><Probe /><MarketplaceCard item={{ kind: 'skill', entry: sampleSkill }} onOpen={() => {}} /></>);

    // Regression: the card once asked for a bare id while the context recorded `skill:<id>`, so no progress showed.
    await act(async () => { fireEvent.click(screen.getByLabelText('Install')); });
    expect(await screen.findByText(/installing/i)).toBeInTheDocument();
    expect(Array.from(mp.installingIds)).toContain(installTrackingKey('skill', 'sample-skill'));
    await act(async () => { releaseSkill(); });

    // A theme card has no Install button until installed, so check the key one level down.
    let pending!: Promise<void>;
    await act(async () => { pending = mp.installTheme('sample-theme'); });
    expect(Array.from(mp.installingIds)).toContain(installTrackingKey('theme', 'sample-theme'));
    await act(async () => { releaseTheme(); await pending; });

    // The footer strip splits on these prefixes to pick which registry to read a name from.
    expect(installTrackingKey('skill', 'a')).toBe('skill:a');
    expect(installTrackingKey('theme', 'b')).toBe('theme:b');
  });
});

describe('install counting (telemetry)', () => {
  const mount = async (over: Parameters<typeof makeClaude>[0]) => { const c = makeClaude(over); await mountProbe(); return c; };

  it('a successful plugin or theme install is counted when signed in; theme rows are filed as theme:<slug>', async () => {
    const c = await mount({ signedIn: true });
    await act(async () => { await mp.installSkill('my-plugin'); await mp.installTheme('ocean-depths'); });
    expect(c.skills.install).toHaveBeenCalledWith('my-plugin');
    expect(c.theme.marketplace.install).toHaveBeenCalledWith('ocean-depths');
    expect(c.marketplaceApi.install).toHaveBeenCalledWith('my-plugin');
    expect(c.marketplaceApi.install).toHaveBeenCalledWith('theme:ocean-depths');
  });

  it('nothing is counted when signed out; the installs still happen', async () => {
    const c = await mount({ signedIn: false });
    await act(async () => { await mp.installSkill('my-plugin'); await mp.installTheme('ocean-depths'); });
    expect(c.skills.install).toHaveBeenCalledWith('my-plugin');
    expect(c.theme.marketplace.install).toHaveBeenCalledWith('ocean-depths');
    expect(c.marketplaceApi.install).not.toHaveBeenCalled();
  });

  it('a counting failure never fails the install, and is logged for plugins', async () => {
    const c = await mount({ signedIn: true, telemetryReject: true });
    await act(async () => {
      await expect(mp.installSkill('my-plugin')).resolves.toBeUndefined();
      await expect(mp.installTheme('ocean-depths')).resolves.toBeUndefined();
    });
    expect(c.marketplaceApi.install).toHaveBeenCalledWith('theme:ocean-depths');
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('[marketplace] install telemetry threw'), expect.any(Error));
  });

  it('a theme that did not land is reported to the caller, not counted and not starred', async () => {
    const c = await mount({ signedIn: true, theme: { install: vi.fn().mockResolvedValue({ status: 'failed', error: 'Theme not found in registry' }) } });
    // WHY: the provider once resolved quietly on { status: 'failed' }, so a missing theme looked like nothing happened.
    await act(async () => { await expect(mp.installTheme('ocean-depths')).rejects.toThrow('Theme not found in registry'); });
    expect(c.marketplaceApi.install).not.toHaveBeenCalled();
    expect(c.appearance.favoriteTheme).not.toHaveBeenCalled();
  });
});

describe('the library refreshes after a change', () => {
  it.each(['installSkill', 'uninstallSkill'] as const)('%s triggers exactly one more installed-list fetch', async (fn) => {
    // WHY: without the SkillContext refresh, marketplace installs would not appear in the drawer until restart.
    const c = makeClaude({ skills: { install: vi.fn(async () => {}), uninstall: vi.fn(async () => {}) } });
    await mountProbe();
    const baseline = listCalls;
    await act(async () => { await mp[fn]('foo'); });
    expect(listCalls).toBe(baseline + 1);
    expect(fn === 'installSkill' ? c.skills.install : c.skills.uninstall).toHaveBeenCalledTimes(1);
  });
});

describe('when an Update is offered', () => {
  const row = (over: Record<string, unknown> = {}) => ({
    id: 'x', displayName: 'Example', description: 'd', tagline: 'd', author: 'T', category: 'productivity', prompt: '/x',
    source: 'marketplace', type: 'plugin', visibility: 'published', version: '1.0.0', components: null, lifeArea: [], tags: [], ...over,
  });
  const OLD = 'a'.repeat(40);
  const NEW = 'b'.repeat(40);
  const catalogCommit = (sourceCommit: string) => ({ catalog: { itemType: 'plugin', origin: { tier: 'community' }, scan: { status: 'unchecked' }, capabilities: [], sourceCommit } });
  const read = async () => { makeClaude(); await mountProbe(); return mp.updateAvailable; };

  // Installs from before commits were recorded have no `commit`: "missing" must not read as "different", or the whole library gets badged.
  it.each([
    ['a newer version', { version: '2.0.0' }, { version: '1.0.0' }, true],
    ['a moved commit even when the version never changed', catalogCommit(NEW), { version: '1.0.0', commit: OLD }, true],
    ['nothing when version and commit both match', catalogCommit(OLD), { version: '1.0.0', commit: OLD }, false],
    ['nothing for an install made before commits were recorded', catalogCommit(NEW), { version: '1.0.0' }, false],
    ['nothing when the catalog lost its commit (Worker outage fallback)', {}, { version: '1.0.0', commit: OLD }, false],
  ])('plugin: %s', async (_t, rowOver, pkg, flagged) => {
    entries = [row(rowOver)];
    packages = { x: { source: 'marketplace', ...pkg } };
    expect((await read()).x).toBe(flagged ? true : undefined);
  });

  // Blocked and turned-off plugins cannot be updated; the Updates tab agrees with skill-provider's listUpdates.
  it('offers nothing for a plugin switched off for safety', async () => {
    entries = [row({ id: 'fine', version: '2.0.0' }), row({ id: 'unsafe', version: '2.0.0', blocked: true }), row({ id: 'off', version: '2.0.0' })];
    packages = { fine: { version: '1.0.0' }, unsafe: { version: '1.0.0' }, off: { version: '1.0.0', turnedOff: true } };
    expect(Object.keys(await read())).toEqual(['fine']);
  });

  const FH_A = themeFingerprint({ fileHashes: { 'manifest.json': 'aa', 'assets/m.svg': 'bb' } })!;
  const themeRow = (over: Record<string, unknown> = {}) => ({ slug: 't', name: 'T', author: 'a', dark: false, source: 'community', features: [], manifestUrl: '', version: '1.0.0', ...over });
  const changed = { 'manifest.json': 'aa', 'assets/m.svg': 'cc' };

  // A theme edited in place with no version bump must still offer Update; every quiet case is one where guessing would badge a library falsely.
  it.each([
    ['files changed under the same version', { fileHashes: changed }, { themeFingerprint: FH_A }, true],
    ['nothing when the listed files are the same (any order)', { fileHashes: { 'assets/m.svg': 'bb', 'manifest.json': 'aa' } }, { themeFingerprint: FH_A }, false],
    ['nothing for an install made before stamps were recorded', { fileHashes: changed }, {}, false],
    ['nothing when the listing carries no hashes', {}, { themeFingerprint: FH_A }, false],
    ['nothing when the kind of evidence changed', { fileHashes: { 'manifest.json': 'aa' } }, { themeFingerprint: 'ch:sha256:abc' }, false],
    ['a newer version even with no stamp recorded', { version: '1.1.0' }, {}, true],
  ])('theme: %s', async (_t, rowOver, pkg, flagged) => {
    themes = [themeRow(rowOver)];
    packages = { 'theme:t': { version: '1.0.0', source: 'marketplace', ...pkg } };
    expect((await read()).t).toBe(flagged ? true : undefined);
  });
});

describe('the footer strip reports each operation and its result', () => {
  let lastAction: Promise<unknown> = Promise.resolve();
  function Actions() {
    const m = useMarketplace();
    // The provider re-throws a failed mutation; swallow it so the test sees what the person sees, the footer.
    const run = (p: () => Promise<unknown>) => () => { lastAction = p().catch(() => {}); };
    return (
      <>
        <button onClick={run(() => m.installSkill('notes'))}>install</button>
        <button onClick={run(() => m.uninstallSkill('notes'))}>uninstall</button>
        <button onClick={run(() => m.update('notes', 'skill'))}>update</button>
        <InstallingFooterStrip />
      </>
    );
  }
  const press = async (name: string) => { await act(async () => { fireEvent.click(screen.getByRole('button', { name })); await lastAction; }); };
  const setup = async (over: Parameters<typeof makeClaude>[0] = {}) => {
    entries = [{ id: 'notes', displayName: 'Notes', type: 'plugin' }];
    const c = makeClaude(over);
    await mountProbe(false, <Actions />);
    return c;
  };

  it.each([
    ['uninstall', { uninstall: vi.fn().mockRejectedValue(new Error("Error invoking remote method 'skills:uninstall': Error: EBUSY: resource busy")) }, /couldn.t uninstall Notes/i],
    ['update', { update: vi.fn().mockRejectedValue(new Error('git clone failed: repository not found')) }, /couldn.t update Notes/i],
  ])('a failed %s is named as that operation, never as an install, with no transport wrapper', async (button, skills, expected) => {
    await setup({ skills });
    await press(button);
    expect(screen.getByText(expected)).toBeInTheDocument();
    expect(screen.queryByText(/failed to install/i)).toBeNull();
    expect(screen.queryByText(/couldn.t install/i)).toBeNull();
    expect(screen.queryByText(/Error invoking remote method/)).toBeNull();
  });

  it('an install that ANSWERED failed is shown as failed with its reason, and is not counted as a download', async () => {
    const c = await setup({ signedIn: true, skills: { install: vi.fn().mockResolvedValue({ status: 'failed', error: 'git clone failed: repository not found', type: 'plugin' }) } });
    await press('install');
    expect(screen.getByText(/git clone failed/i)).toBeInTheDocument();
    expect(c.marketplaceApi.install).not.toHaveBeenCalled();
  });

  it('an install that worked is not called failed just because the refresh after it failed', async () => {
    await setup();
    listFails = true;
    await press('install');
    expect(screen.queryByText(/couldn.t install/i)).toBeNull();
    expect(screen.queryByText(/failed to install/i)).toBeNull();
  });

  it('a failed install stays until dismissed however long it is left, and trying again clears it', async () => {
    const install = vi.fn()
      .mockResolvedValueOnce({ status: 'failed', error: 'repository not found', type: 'plugin' })
      .mockResolvedValueOnce({ status: 'failed', error: 'repository not found', type: 'plugin' })
      .mockImplementationOnce(() => new Promise(() => {}));
    await setup({ skills: { install } });
    // Fake timers BEFORE the failure, so any auto-clear timer it schedules is one this test controls.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      await press('install');
      await act(async () => { vi.advanceTimersByTime(60_000); });
      expect(screen.getByText(/repository not found/i)).toBeInTheDocument();
    } finally { vi.useRealTimers(); }
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Dismiss' })); });
    expect(screen.queryByText(/couldn.t install Notes/i)).toBeNull();

    await press('install');
    expect(screen.getByText(/couldn.t install Notes/i)).toBeInTheDocument();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'install' })); });
    expect(screen.queryByText(/couldn.t install Notes/i)).toBeNull();
  });

  it('an uninstall in progress says Uninstalling, not Installing', async () => {
    await setup({ skills: { uninstall: vi.fn(() => new Promise(() => {})) } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'uninstall' })); });
    expect(screen.getByText(/uninstalling/i)).toBeInTheDocument();
    expect(screen.queryByText(/^\s*installing/i)).toBeNull();
  });
});
