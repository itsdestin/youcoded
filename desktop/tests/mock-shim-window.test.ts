// @vitest-environment jsdom
// The parts of mock-shim.ts needing a window: URL scenarios (engine states) and the voice fake's timers. The rest is in
// mock-shim.test.ts.
import { seedSitePages } from '../src/renderer/dev/workbench/fixtures/site-pages';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { join } from 'node:path';
import { createStore } from '../src/renderer/dev/workbench/mock-store';
import { createMockShim, setLatency, HAND_WRITTEN, createVoiceMock } from '../src/renderer/dev/workbench/mock-shim';
import { SCENARIO_IDS, type ScenarioId } from '../src/renderer/dev/workbench/scenarios';
import { MOCK_ONLY } from '../src/renderer/dev/workbench/mock-only';
import { createMapleHouse } from '../src/renderer/dev/workbench/fixtures/home-page';
import type { VoiceEvent } from '../src/shared/voice-types';
import { readSource } from './helpers/guard-scope';
import { bootPreload } from './helpers/preload-vm';
import { bridgeMethods } from '../src/shared/bridge-methods';

setLatency(0);

// The local-engine states the workbench must be able to show: UI is signed off there, so a state the fake cannot
// produce is never looked at. These assert the FAKE on purpose.
describe('site pages', () => {
  function pagesFor(scenario: 'site' | 'default' = 'site') {
    window.history.replaceState({}, '', `/?scenario=${scenario}`);
    return createMockShim(createStore(scenario)).pages as Required<NonNullable<Window['claude']['pages']>>;
  }
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); window.history.replaceState({}, '', '/'); });

  it('uses everyday conversation shortcuts for public website visitors only', async () => {
    window.history.replaceState({}, '', '/?scenario=site');
    const site = createMockShim(createStore('site'));
    expect((await site.skills.getChips()).map((c: any) => c.label)).toEqual(['Journal', 'Inbox', 'Briefing', 'Draft Text']);
    window.history.replaceState({}, '', '/?scenario=default');
    const normal = createMockShim(createStore('default'));
    expect((await normal.skills.getChips()).map((c: any) => c.label)).toContain('Git Status');
  });

  it('lists only Office and the pinned Home and Finance using the existing pages', async () => {
    const pages = pagesFor();
    expect((await pages.list()).map(({ id, name, pinned }) => ({ id, name, pinned }))).toEqual([
      { id: 'builtin:office', name: 'Office', pinned: false },
      { id: 'page-home', name: 'Home', pinned: true },
      { id: 'page-money', name: 'Finance', pinned: true },
    ]);
    const normal = pagesFor('default');
    for (const id of ['page-home', 'page-money']) {
      const publicPage = await pages.get(id), original = await normal.get(id);
      expect(publicPage.ok && original.ok && publicPage.page.html === original.page.html).toBe(true);
    }
  });

  it('carries the same custom house through default and site page metadata', async () => {
    const expected = { version: 1, paths: ['M3 10 L12 3 L21 10', 'M5 9 L5 21 L10 21 L10 15 L14 15 L14 21 L19 21 L19 9'] };
    for (const scenario of ['default', 'site'] as const) {
      const pages = pagesFor(scenario);
      const summary = (await pages.list()).find(page => page.id === 'page-home');
      expect(summary?.icon).toBe('page');
      expect(summary?.customIcon).toEqual(expected);
      const document = await pages.get('page-home');
      expect(document.ok && document.page.customIcon).toEqual(expected);
    }
  });

  it('starts connected to a made-up house and operates its controls without network access', async () => {
    vi.useFakeTimers();
    const outbound = vi.fn(() => { throw new Error('Network must not be used'); });
    vi.stubGlobal('fetch', outbound);
    const pages = pagesFor();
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

  it('serves a public demo with no person name and no private address', () => {
    const house = createMapleHouse()({ url: 'http://home.demo.invalid:8123/api/house' });
    const served = JSON.stringify([seedSitePages().map(({ html: _html, ...page }) => page), house]);
    expect(served).not.toMatch(/destin|grandma|\b(100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])|192\.168|10\.\d+)\.\d+\.\d+/i);
  });

  it('keeps Finance edits in memory and resets without changing default fixtures', async () => {
    const pages = pagesFor();
    const finance = await pages.get('page-money');
    expect(finance.ok).toBe(true);
    if (!finance.ok) return;
    const data = finance.page.data as any;
    expect(data.accounts[0]).toMatchObject({ institution: 'Demo Community Bank', name: 'Everyday checking' });
    expect(data.accounts.filter((a: any) => !a.institution.startsWith('Demo '))).toEqual([]);
    await pages.setData('page-money', { ...data, settings: { ...data.settings, warnPct: 45 } });
    const edited = await pages.get('page-money');
    expect(edited.ok && (edited.page.data as any).settings.warnPct).toBe(45);
    const fresh = await pagesFor().get('page-money');
    expect(fresh.ok && (fresh.page.data as any).settings.warnPct).toBe(30);
    const normal = pagesFor('default');
    const money = await normal.get('page-money'), home = await normal.get('page-home');
    expect(money.ok && money.page.name).toBe('Money');
    expect(money.ok && (money.page.data as any).accounts[0].institution).toBe('Demo Community Bank');
    expect(home.ok && home.page.connections?.[0].approved).toBe(false);
    expect((await normal.list()).filter((p) => p.pinned).map((p) => p.id)).toEqual(['page-money', 'page-analytics', 'page-paint']);
  });
});

describe('engine states', () => {
  /** The scenario is read off the URL when the shim is built, so the URL is set
   *  first — the same way the workbench itself is driven. */
  function shimFor(query: string) {
    window.history.replaceState({}, '', query || '/');
    const asked = new URLSearchParams(query.replace(/^[^?]*/, '')).get('scenario') ?? 'default';
    // The workbench itself takes whatever the URL says; a name that is not a real
    // scenario here would silently seed `default` and make a test pass for the
    // wrong reason.
    const scenario = SCENARIO_IDS.find((id) => id === asked);
    if (!scenario) throw new Error(`not a workbench scenario: ${asked}`);
    return createMockShim(createStore(scenario as ScenarioId)) as any;
  }

  afterEach(() => { vi.useRealTimers(); window.history.replaceState({}, '', '/'); });

  describe('the workbench can show every local-engine state T23 draws', () => {
    it('a model that STOPPED LOADING after a change, so the red box and its Undo are reviewable', async () => {
      const settings = await shimFor('/?localSettings=failed').models.settings('Qwen3.5-9B-Q8_0');
      // The engine's own line, not invented prose: the dialog quotes whatever it is handed.
      expect(settings.lastLoadError).toContain('ErrorOutOfDeviceMemory');
      expect(settings.lastChange.before).toEqual({ gpuLayers: 'auto' });
      const undone = await shimFor('/?localSettings=failed').models.undoLastChange('Qwen3.5-9B-Q8_0');
      expect(undone.gpuLayers).toBe('auto');
      expect(undone.lastLoadError).toBeUndefined();
    });

    it('a size whose context memory is only a CEILING, so "up to" is reviewable', async () => {
      const rows = await shimFor('/').models.quants('unsloth/Qwen3.5-4B-GGUF');
      expect(rows.some((r: any) => r.fit.breakdown.contextBytesIsUpperBound === true)).toBe(true);
    });

    it('the advice line on every verdict that is not "fits" (R8)', async () => {
      const rows = await shimFor('/').models.quants('unsloth/Qwen3.5-4B-GGUF');
      for (const r of rows) {
        if (r.fit.fit === 'fits') expect(r.fit.breakdown.advice).toBeUndefined();
        else expect(r.fit.breakdown.advice).toBe("Lower this model's context length in its Settings to shrink this.");
      }
    });

    it('a save that is PENDING and then clears, which is what the dialog’s poll exists for', async () => {
      vi.useFakeTimers();
      const models = shimFor('/').models;
      const saved = await models.setSettings('Qwen3.5-9B-Q8_0', { keepLoaded: true });
      expect(saved.pendingApply).toBe(true);
      await vi.advanceTimersByTimeAsync(4100);
      expect((await models.settings('Qwen3.5-9B-Q8_0')).pendingApply).toBeUndefined();
    });

    it('an engine RUNNING WITHOUT each model’s settings, with the machine’s own reason', async () => {
      const status = await shimFor('/?scenario=refused').engine.status();
      // Only a running engine can be in this state at all.
      expect(status.state).toBe('running');
      expect(status.modelSettingsInForce).toBe(false);
      expect(status.modelSettingsError).toContain('EACCES');
    });

    it('…and the OTHER shape of that message, where no reason came back', async () => {
      // Two shapes that look nothing alike — an amber box quoting the machine, and
      // a grey block with two buttons and no quote. Signing off the first says
      // nothing about the second, so both have to be reachable.
      const status = await shimFor('/?scenario=refused&reason=none').engine.status();
      expect(status.modelSettingsInForce).toBe(false);
      expect(status.modelSettingsError).toBeNull();
    });

    it('the settings are in force everywhere else, and unanswered on a stopped engine', async () => {
      expect((await shimFor('/?scenario=stress').engine.status()).modelSettingsInForce).toBe(true);
      // `undefined`, never `false`: a stopped engine has no run to report on.
      expect((await shimFor('/').engine.status()).modelSettingsInForce).toBeUndefined();
    });

    it('a saved engine setting that has not landed yet — and a REAL status push that clears it', async () => {
      vi.useFakeTimers();
      const engine = shimFor('/').engine;
      const seen: any[] = [];
      const off = engine.onStatusChanged((s: any) => seen.push(s));
      // A no-op registrar (what this was before) leaves the card showing the
      // pending line for ever: the card learns the change landed ONLY from a push.
      expect(typeof off).toBe('function');
      const after = await engine.setConfig({ speed: { speculative: false } });
      expect(after.configApplyPending).toBe(true);
      await vi.advanceTimersByTimeAsync(4100);
      expect(seen).toHaveLength(1);
      expect(seen[0].configApplyPending).toBe(false);
      off();
    });

    it('an apply that FAILS, which is the only place its real message can be shown', async () => {
      vi.useFakeTimers();
      const engine = shimFor('/?scenario=refused').engine;
      expect((await engine.status()).configApplyError).toBeNull();
      await engine.setConfig({ speed: { compressCache: false } });
      await vi.advanceTimersByTimeAsync(4100);
      expect((await engine.status()).configApplyError).toContain('EACCES');
    });
  });
});

// jsdom because the voice fake below schedules with window.setTimeout.
// The practice app must never open an outside page (window.open would hang the screenshot browser); it only remembers
// the address.
describe('outside pages', () => {
  afterEach(() => { vi.restoreAllMocks(); delete (globalThis as any).__workbenchOpenedUrls; });

  it('openExternal opens nothing and remembers the address', async () => {
    const open = vi.spyOn(window, 'open').mockImplementation(() => null);
    vi.spyOn(console, 'info').mockImplementation(() => {});
    const shim = createMockShim(createStore('default')) as any;
    await shim.shell.openExternal('https://github.com/itsdestin/youcoded/issues/new');
    expect(open).not.toHaveBeenCalled();
    expect((globalThis as any).__workbenchOpenedUrls).toEqual(['https://github.com/itsdestin/youcoded/issues/new']);
  });
});

describe('mock contract', () => {
  // Reads preload.ts and remote-shim.ts as text: the mock's run-time lists (HAND_WRITTEN, MOCK_ONLY) are checked against
  // what the real bridges declare. A channel may exist only in remote-shim, so either file counts as real.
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

    /** `'on.something'`: is there a `something` in remote-shim's `on` block? Namespace-scoped, because a bare leaf match
     *  calls `permissions.list` real when any namespace has `list:`. */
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
    // Pins the namespace scoping of the preload scan: a scan that finds nothing would let the parity cases pass
    // vacuously.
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

    // The same for the remote-shim scan.
    it('the remote-shim scan actually resolves known channels', () => {
      expect(existsInRemoteShim('session.open')).toBe(true);
      expect(existsInRemoteShim('providers.list')).toBe(true);
      expect(existsInRemoteShim('on.thisDoesNotExist')).toBe(false);
      // Probe something that does NOT exist: `notifications` has no namespace, while `list:`/`remove:` are real leaves.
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

  // The fake follows the voice event contract (voice-types.ts): `cancel` emits nothing, `stop` emits exactly one
  // `final`; a composer trusting it would otherwise clear text the real app keeps.
  describe('the workbench voice fake', () => {
    /** Start the fake, let it "hear" a few seconds of its scripted sentence, and
     *  hand back the recorder so the caller can clear it and watch what one more
     *  call emits. */
    async function listening() {
      const voice = createVoiceMock(null);
      const seen: VoiceEvent[] = [];
      voice.onEvent((e) => seen.push(e));
      await voice.start();
      await vi.advanceTimersByTimeAsync(3000);
      // Sanity: without this, every assertion below would pass just as well on a
      // fake that never started listening at all.
      expect(seen.some((e) => e.type === 'partial')).toBe(true);
      seen.length = 0;
      return { voice, seen };
    }

    // Guards the sentence-based greying and the heartbeat; deleting either left the suite green.
    it("the fake greys by sentence, not by a fixed number of words", async () => {
      vi.useFakeTimers();
      try {
        const voice = createVoiceMock(null);
        const seen: VoiceEvent[] = [];
        voice.onEvent((e) => seen.push(e));
        await voice.start();
        // Long enough for the script to pass its question mark.
        await vi.advanceTimersByTimeAsync(8000);
        const partials = seen.filter((e): e is Extract<VoiceEvent, { type: 'partial' }> => e.type === 'partial');
        expect(partials.length).toBeGreaterThan(3);
        // Every solid half ends at a sentence mark (or is empty, before the first one).
        for (const p of partials) {
          if (p.committed) expect(p.committed.trimEnd()).toMatch(/[.?!]$/);
        }
        // And the grey half is NOT always two words — that is the old rule.
        expect(partials.some((p) => p.tail.split(' ').filter(Boolean).length !== 2)).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });

    it('the fake pushes a heartbeat with every partial', async () => {
      vi.useFakeTimers();
      try {
        const voice = createVoiceMock(null);
        const seen: VoiceEvent[] = [];
        voice.onEvent((e) => seen.push(e));
        await voice.start();
        await vi.advanceTimersByTimeAsync(4000);
        const partials = seen.filter((e) => e.type === 'partial').length;
        const beats = seen.filter((e) => e.type === 'heartbeat').length;
        expect(partials).toBeGreaterThan(0);
        // The composer's watchdog arms when heartbeats STOP, so the fake must send them.
        expect(beats).toBe(partials);
      } finally {
        vi.useRealTimers();
      }
    });

    // After the silence stop, a later stop() must not emit a second `final`: the composer would paste twice.
    it('a stop after the fake has already closed itself emits no second final', async () => {
      vi.useFakeTimers();
      try {
        const voice = createVoiceMock(null);
        const seen: VoiceEvent[] = [];
        voice.onEvent((e) => seen.push(e));
        await voice.start();
        // Past the end of the script AND its two quiet seconds.
        await vi.advanceTimersByTimeAsync(30000);
        expect(seen.filter((e) => e.type === 'final')).toHaveLength(1);
        await voice.stop();
        await vi.advanceTimersByTimeAsync(5000);
        expect(seen.filter((e) => e.type === 'final')).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it("the fake's cancel emits no final", async () => {
      vi.useFakeTimers();
      try {
        const { voice, seen } = await listening();
        await voice.cancel();
        await vi.advanceTimersByTimeAsync(5000);
        expect(seen).toEqual([]);
      } finally {
        vi.useRealTimers();
      }
    });

    it("the fake's stop emits exactly one final", async () => {
      vi.useFakeTimers();
      try {
        const { voice, seen } = await listening();
        await voice.stop();
        await vi.advanceTimersByTimeAsync(5000);
        expect(seen.filter((e) => e.type === 'final')).toHaveLength(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('the fake offers the two desktop-only members the composer gates on', async () => {
      const voice = createVoiceMock(null);
      // Without these the composer takes the Android path (no microphone).
      expect(typeof voice.sendAudio).toBe('function');
      expect(typeof voice.micAccess).toBe('function');
      await expect(voice.micAccess!()).resolves.toBe('granted');
    });

    it('the fake download passes through unpacking before ready', async () => {
      vi.useFakeTimers();
      try {
        const voice = createVoiceMock('needs-download');
        const states: string[] = [];
        voice.onEvent((e) => { if (e.type === 'readiness') states.push(e.readiness.state); });
        await voice.download();
        await vi.advanceTimersByTimeAsync(20_000);
        // The unpack is the longest single wait of the first run; if the fake
        // skipped it, that card would never be reviewed by anyone.
        expect(states).toContain('unpacking');
        expect(states.indexOf('unpacking')).toBeLessThan(states.indexOf('ready'));
        expect(states[states.length - 1]).toBe('ready');
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
