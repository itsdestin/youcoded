// @vitest-environment jsdom
// Parity between the workbench's fake backend and the REAL bridges: every channel the fake
// hand-writes must exist in preload.ts or remote-shim.ts (or be registered MOCK_ONLY), so the
// real renderer cannot drift from what screenshot runs exercise. The fake's own behaviour is
// deliberately not tested here: a break in it shows up when a screenshot run fails.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { join } from 'node:path';
import { createStore } from '../src/renderer/dev/workbench/mock-store';
import { createMockShim, setLatency, HAND_WRITTEN } from '../src/renderer/dev/workbench/mock-shim';
import { seedSitePages } from '../src/renderer/dev/workbench/fixtures/site-pages';
import { createMapleHouse } from '../src/renderer/dev/workbench/fixtures/home-page';
import { MOCK_ONLY } from '../src/renderer/dev/workbench/mock-only';
import { readSource } from './helpers/guard-scope';
import { bootPreload } from './helpers/preload-vm';
import { bridgeMethods } from '../src/shared/bridge-methods';

setLatency(0);

// The one thing about the fake's own behaviour that is checked: the public website demo is real output,
// so it must carry nothing private and must never reach the network.
describe('the public demo pages', () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); window.history.replaceState({}, '', '/'); });
  const sitePages = () => {
    window.history.replaceState({}, '', '/?scenario=site');
    return createMockShim(createStore('site')).pages as Required<NonNullable<Window['claude']['pages']>>;
  };

  it('starts connected to a made-up house and operates its controls without network access', async () => {
    vi.useFakeTimers();
    const outbound = vi.fn(() => { throw new Error('Network must not be used'); });
    vi.stubGlobal('fetch', outbound);
    const pages = sitePages();
    const home = await pages.get('page-home');
    expect(home.ok).toBe(true);
    if (!home.ok) return;
    expect(home.page.connections?.[0]).toMatchObject({ approved: true, savedKey: true, address: 'home.demo.invalid:8123' });
    const ask = async (change?: object) => {
      const answer = pages.fetch('page-home', { url: 'http://home.demo.invalid:8123/api/house', ...(change ? { method: 'POST', body: JSON.stringify(change) } : {}) });
      await vi.advanceTimersByTimeAsync(150);
      const result = await answer;
      expect(result.ok).toBe(true);
      return result.ok ? JSON.parse(result.body) : null;
    };
    const lamp = (house: any) => house.rooms.flatMap((r: any) => r.lights).find((l: any) => l.id === 'shelf');
    expect(lamp(await ask()).on).toBe(false);
    await ask({ what: 'light', id: 'shelf' });
    expect(lamp(await ask()).on).toBe(true);
    expect((await pages.fetch('page-home', { url: 'https://example.com' })).ok).toBe(false);
    const call = { page: 'page-home', frame: 'f' };
    expect((await pages.socketOpen({ ...call, url: 'http://home.demo.invalid:8123/api/websocket' })).ok).toBe(false);
    expect((await pages.videoStart({ ...call, connection: 'hub', target: 'camera.any', offer: 'v=0' })).ok).toBe(false);
    for (const op of ['connect', 'reconnect', 'sync', 'status'] as const) expect((await pages.plaid('page-money', { op } as any)).ok).toBe(false);
    expect(outbound).not.toHaveBeenCalled();
  });

  it('serves no person name, private address or real bank', async () => {
    const house = createMapleHouse()({ url: 'http://home.demo.invalid:8123/api/house' });
    const served = JSON.stringify([seedSitePages().map(({ html: _html, ...page }) => page), house]);
    expect(served).not.toMatch(/destin|grandma|\b(100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])|192\.168|10\.\d+)\.\d+\.\d+/i);
    const finance = await sitePages().get('page-money');
    expect(finance.ok).toBe(true);
    if (!finance.ok) return;
    const accounts = (finance.page.data as any).accounts;
    expect(accounts.length).toBeGreaterThan(0);
    expect(accounts.filter((a: any) => !a.institution.startsWith('Demo '))).toEqual([]);
  });
});

describe('mock contract', () => {
  // The mock's run-time lists (HAND_WRITTEN, MOCK_ONLY) are checked against what the real bridges declare.
  // A channel may exist only in remote-shim (read as text), so either one counts as real.
  const remoteShim = readSource(join(__dirname, '../src/renderer/remote-shim.ts'));
  const mockOnly = new Set(MOCK_ONLY.map((m) => m.channel));

  // `'session.list'` -> a `list` inside `session`, on the preload as a window boots it or in the shared member table.
  const has = (root: any, p: string) => p.split('.').reduce((o, k) => (o == null ? undefined : o[k]), root) !== undefined;
  const booted = bootPreload().claude;
  const sharedMembers = bridgeMethods({ call: async () => undefined });
  const existsInPreload = (p: string) => has(booted, p);

  // remote-shim nests its namespaces one level deeper than preload (indent 4, with
  // members at indent 6), so it needs its own brace scan rather than reusing
  // namespaceBlock's indent-2 pattern.
  function remoteShimNamespaceBlock(ns: string): string | null {
    const start = remoteShim.search(new RegExp(`^    ${ns}: \\{`, 'm'));
    if (start < 0) return null;
    const end = remoteShim.indexOf('\n    },', start);
    return end < 0 ? remoteShim.slice(start) : remoteShim.slice(start, end);
  }

  /** `'on.something'` -> is there a `something` inside remote-shim's `on` block?
   *
   *  WHY namespace-scoped and not a bare leaf match (which is what this was until
   *  2026-08-11): a leaf regex reports `permissions.list` as REAL because some
   *  other namespace happens to have a `list:`. That false positive made the
   *  MOCK_ONLY staleness check below fail the moment MOCK_ONLY got its first
   *  entries — the check would have kept firing for any future `*.list` or
   *  `*.remove` channel too. Scoping is strictly stronger; `on.something`, the
   *  one channel that legitimately relies on this fallback, still resolves. */
  function existsInRemoteShim(path: string): boolean {
    if (has(sharedMembers, path)) return true;
    const parts = path.split('.');
    if (parts.length === 1) {
      return new RegExp(`\\b${parts[0]}\\s*:`).test(remoteShim);
    }
    const block = remoteShimNamespaceBlock(parts[0]);
    return !!block && new RegExp(`^      ${parts[1]}\\s*[:(]`, 'm').test(block);
  }

  function existsSomewhereReal(path: string): boolean {
    return existsInPreload(path) || existsInRemoteShim(path);
  }

  describe('workbench mock contract', () => {
    // What this protects: the namespace scoping every parity case below relies on.
    // It pins product facts about preload.ts — session.list, the top-level
    // getPlatform and theme.readFile are exposed; memoryCheck lives under
    // `models`, not `session` — and that a channel in the wrong namespace does not
    // resolve. If preload is reformatted so the scan finds nothing, the parity
    // cases would pass vacuously; this fails instead.
    it('the preload scan actually resolves known channels', () => {
      expect(existsInPreload('session.list')).toBe(true);
      expect(existsInPreload('getPlatform')).toBe(true);
      expect(existsInPreload('theme.readFile')).toBe(true);
      expect(existsInPreload('session.thisDoesNotExist')).toBe(false);
      // The bug the scoping exists to catch: `memoryCheck` is real, but it lives
      // in `models`, not `session`. A file-wide regex would call this true.
      expect(existsInPreload('session.memoryCheck')).toBe(false);
      expect(existsInPreload('models.memoryCheck')).toBe(true);
    });

    // What this protects: remote-shim's namespace scoping, which the fallback and
    // MOCK_ONLY staleness cases below rely on. It pins product facts about
    // remote-shim.ts — session.open (both bridges), providers.list and
    // permissions.list are exposed; there is no notifications namespace — so a
    // scan that resolved nothing, or matched a leaf in the wrong namespace, fails
    // here instead of letting those cases pass vacuously.
    it('the remote-shim scan actually resolves known channels', () => {
      expect(existsInRemoteShim('session.open')).toBe(true);
      expect(existsInRemoteShim('providers.list')).toBe(true);
      expect(existsInRemoteShim('on.thisDoesNotExist')).toBe(false);
      // The false positive that scoping exists to kill. This probe used to be
      // `permissions.list` / `permissions.remove`, which stopped proving anything
      // the moment permissions gained a real remote-shim namespace (M5 2a) — a
      // probe has to name something that genuinely does NOT exist. `notifications`
      // has no namespace in the shim, while `list:` and `remove:` are real leaves
      // elsewhere in the file, so an unscoped leaf match would resolve these.
      expect(existsInRemoteShim('notifications.list')).toBe(false);
      expect(existsInRemoteShim('notifications.remove')).toBe(false);
      // ...and permissions, which DID gain one, must now resolve.
      expect(existsInRemoteShim('permissions.list')).toBe(true);
    });

    // The rule that keeps UI-first development honest: a hand-written channel
    // either mirrors something real, or is registered as not-yet-built.
    it('every hand-written channel is real or registered MOCK_ONLY', () => {
      const orphans = HAND_WRITTEN.filter((p) => !mockOnly.has(p) && !existsSomewhereReal(p));
      expect(orphans).toEqual([]);
    });

    // The preload scan is the strict one, so record which channels rely on the
    // looser remote-shim fallback. If this list grows unexpectedly, something is
    // passing on a leaf match that the namespace-scoped scan would have caught.
    it('only the known channels fall back to remote-shim', () => {
      const shimOnly = HAND_WRITTEN.filter((p) => !existsInPreload(p) && existsInRemoteShim(p));
      expect(shimOnly).toEqual([]);
    });

    // A stale registry is worse than none — it would keep claiming a feature is
    // unbuilt after it shipped.
    it('no MOCK_ONLY entry has since gained a real channel', () => {
      expect(MOCK_ONLY.filter((m) => existsSomewhereReal(m.channel))).toEqual([]);
    });

    it('every MOCK_ONLY entry names the feature it belongs to', () => {
      expect(MOCK_ONLY.filter((m) => !m.feature.trim())).toEqual([]);
    });

    // Derived from preload.ts: a hand list once missed a top-level callable and the app crashed at boot.
    it('implements every top-level callable preload exposes', () => {
      const topLevel = Object.keys(booted).filter((k) => !booted[k] || typeof booted[k] !== 'object'); // members, not namespaces

      // Sanity: if this scan returns nothing the assertion below is vacuous.
      expect(topLevel).toContain('getIncognito');
      expect(topLevel.length).toBeGreaterThanOrEqual(9);

      const written = new Set(HAND_WRITTEN);
      expect(topLevel.filter((m) => !written.has(m))).toEqual([]);
    });
  });
});
