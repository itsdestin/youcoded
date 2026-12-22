import { seedPages } from '../fixtures/pages';
import { seedSitePages } from '../fixtures/site-pages';
import { kitPiecesPage } from '../fixtures/kit-pieces-page';
import { createMapleHouse } from '../fixtures/home-page';
import {
  OFFICE_PAGE_SUMMARY,
  type PagesBridge,
  type PageDocument,
  type PageSummary,
  type SavedPageKey,
} from '../../../../shared/pages-types';
import { delay } from './latency';

// Workbench fake: window.claude.pages.

/** Scenario-specific in-memory pages. Pins publish like the real host. */
export function createPagesMock(scenario: string): PagesBridge {
  const empty = scenario === 'empty';
  const site = scenario === 'site';
  const house = createMapleHouse();
  // Office is built in, so listed in every scenario. Unpinned: a fourth pinned header button re-packs the
  // session strip under a journey's click.
  let pages: PageDocument[] = [OFFICE_PAGE, ...(empty ? [] : site ? seedSitePages() : seedPages())];
  // `?pagesKit=1` also lists the kit showcase (fixtures/kit-pieces-page.ts); another value opens that section
  // first at phone width.
  const pagesKit = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('pagesKit') : null;
  if (pagesKit && !site) pages = [...pages, kitPiecesPage(pagesKit === '1' ? null : pagesKit)];
  // `?pagesMenu=kind` opens its Meal dropdown, to photograph the page kit's own list.
  if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('pagesMenu') === 'kind') {
    pages = pages.map((p) => (p.id !== 'page-kit-pieces' ? p : { ...p, data: { ...((p.data as Record<string, unknown> | null) ?? {}), demoMenu: 'k-meal' } }));
  }
  // `?pagesHome=connected` shows Home already allowed; `=refused` puts a website in the address box.
  const homeView = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('pagesHome') : null;
  if (site || homeView === 'connected' || homeView === 'refused') {
    pages = pages.map((p) => (p.id !== 'page-home' ? p : {
      ...p,
      connections: (p.connections ?? []).map((c) => (c.kind !== 'device' ? c
        : homeView === 'refused' && !site ? { ...c, address: 'my-home.example.com' }
          : { ...c, address: site ? 'home.demo.invalid:8123' : '100.64.0.50:8123', approved: true, savedKey: true })),
      ...(homeView === 'refused' && !site ? {} : { refresh: { at: new Date().toISOString(), failed: false } }),
    }));
  }
  // One key is already saved, so the Weather page shows "Uses your saved key".
  const savedServices = new Map<string, string>(empty || site ? [] : [['OpenWeather', 'api.openweathermap.org']]);
  const subs = new Set<(p: PageSummary[]) => void>();
  const summaries = () => pages.map(({ html: _html, data: _data, ...rest }) => rest);
  const publish = () => subs.forEach((cb) => cb(summaries()));
  return {
    list: async () => summaries(),
    get: async (id) => {
      const page = pages.find((p) => p.id === id);
      // The `#menu-open` screen opens the dropdown on the frame's load, so hold until the page says it has the
      // keyboard, or Escape closes the whole page. Chrome refuses focus to a sandboxed page nobody pressed in,
      // so the app gives it.
      if (id === 'page-kit-pieces' && (page?.data as { demoMenu?: string } | null)?.demoMenu) {
        const w = window as unknown as { __shootInflight?: number; __shootHoldUntil?: number };
        if (typeof w.__shootInflight === 'number') {
          w.__shootInflight += 1;
          // The hold ends at once; the long cap only matters on a very busy machine.
          w.__shootHoldUntil = performance.now() + 30000;
          // Focus only when the page ASKS (it asks only once loaded and while unfocused): focus given before its
          // document replaces the frame's blank one is lost though the frame looks focused. Blur first, since
          // refocusing does nothing; at most every 500ms, or an ask in flight blurs it again and closes the list.
          let held = true, lastGive = -Infinity;
          const release = () => { if (!held) return; held = false; window.removeEventListener('message', heard); w.__shootHoldUntil = 0; w.__shootInflight = (w.__shootInflight ?? 1) - 1; };
          const heard = (e: MessageEvent) => {
            const type = (e.data as { type?: unknown } | null)?.type;
            if (type !== 'yc-workbench-frame-keyboard' && type !== 'yc-workbench-frame-wants-keyboard') return;
            const frame = [...document.querySelectorAll('iframe')].find((f) => f.contentWindow === e.source);
            if (!frame) return;
            if (type === 'yc-workbench-frame-keyboard') { release(); return; }
            if (document.activeElement !== frame) { frame.focus(); lastGive = performance.now(); }
            else if (performance.now() - lastGive >= 500) { frame.blur(); frame.focus(); lastGive = performance.now(); }
          };
          window.addEventListener('message', heard);
          setTimeout(release, 30000);
        }
      }
      return page
        ? { ok: true, page }
        : { ok: false, failure: { kind: 'missing', message: 'This page is no longer in your library.' } };
    },
    setPinned: async (id, pinned) => {
      pages = pages.map((p) => (p.id === id ? { ...p, pinned } : p));
      publish();
      return summaries();
    },
    // Page data lives for the tab.
    setData: async (id, data) => {
      if (!pages.some((p) => p.id === id)) return { ok: false, message: 'This page is no longer in your library.' };
      pages = pages.map((p) => (p.id === id ? { ...p, data } : p));
      return { ok: true };
    },
    // No network: page numbers are baked in and requests are refused, except an allowed device connection
    // (the made-up house). Plaid reads answer "not set up"; connecting says why nothing opens.
    plaid: async (_id, req) => (req?.op === 'connect' || req?.op === 'reconnect'
      ? { ok: false as const, op: req.op, code: 'UNSUPPORTED', message: 'The practice app cannot sign in to banks. Try this in YouCoded on your computer.' }
      : { ok: false as const, op: req?.op ?? 'status', code: 'NO_KEYS', message: 'No Plaid keys in the practice app.' }),
    // Programs run nowhere: a canned, labelled result.
    runProgram: async (_id, file, input) => ({ ok: true as const, output: JSON.stringify({ practice: true, file, inputBytes: input.length }), exitCode: 0 }),
    stopPrograms: async () => ({ ok: true as const }),
    fetch: async (id, req) => {
      const page = pages.find((p) => p.id === id);
      const device = page?.connections?.find((c) => c.kind === 'device' && c.approved);
      if (device && device.kind === 'device' && req.url.startsWith(`http://${device.address}/`)) {
        // These fake answers bypass window.fetch, so count them in flight, or the screenshot tool shoots a page
        // still loading.
        const w = window as unknown as { __shootInflight?: number };
        const counted = typeof w.__shootInflight === 'number';
        if (counted) w.__shootInflight = (w.__shootInflight ?? 0) + 1;
        try {
          await delay(120);
          const answer = house(req);
          if (answer) return answer;
        } finally {
          if (counted) w.__shootInflight = (w.__shootInflight ?? 1) - 1;
        }
      }
      return { ok: false as const, reason: 'network' as const, message: 'The workbench has no network; this page shows saved numbers.' };
    },
    // No live socket or camera: a device that isn't there.
    socketOpen: async () => noLive(),
    socketSend: async () => noLive(),
    socketClose: async () => ({ ok: true as const }),
    socketPing: async () => noLive(),
    videoStart: async () => noLive(),
    videoStop: async () => ({ ok: true as const }),
    videoPing: async () => noLive(),
    onSocketEvent: () => () => {},
    onChanged: (cb) => { subs.add(cb); return () => { subs.delete(cb); }; },
    // Allow: every waiting line becomes approved, a pasted key is saved, and the page reads "Updated just now".
    approve: async (id, keys, addresses = {}) => {
      await delay();
      pages = pages.map((p) => {
        if (p.id !== id) return p;
        // A device takes the address the person allowed.
        const conns = (p.connections ?? []).map((c) => (c.kind === 'device' && addresses[c.id] ? { ...c, address: addresses[c.id] } : c));
        for (const c of conns) {
          if ((c.kind === 'key' || c.kind === 'device') && keys[c.id] && keys[c.id] !== 'saved') savedServices.set(c.service, c.address);
        }
        // Allowing or dismissing "code changed" records the current code.
        return { ...p, codeChanged: false, connections: conns.map((c) => ({ ...c, approved: true, ...(c.kind === 'key' || c.kind === 'device' ? { savedKey: true } : {}) })), refresh: p.refresh ?? (conns.some((c) => c.kind !== 'session') ? { at: new Date().toISOString(), failed: false } : undefined) };
      });
      publish();
      return { ok: true, pages: summaries() };
    },
    // Remove: the line stays listed but waiting, so the page asks again.
    removeConnection: async (id, connectionId) => {
      pages = pages.map((p) => (p.id !== id ? p : { ...p, refresh: undefined, connections: (p.connections ?? []).map((c) => (c.id === connectionId ? { ...c, approved: false } : c)) }));
      publish();
      return summaries();
    },
    refresh: async (id) => {
      await delay(900);
      pages = pages.map((p) => (p.id === id ? { ...p, refresh: { at: new Date().toISOString(), failed: false } } : p));
      publish();
      return summaries();
    },
    savedKeys: async () => listSavedKeys(),
    // A key is service AND address, so one page's key cannot reach another host.
    deleteSavedKey: async (service, address) => {
      if (savedServices.get(service) === address) savedServices.delete(service);
      pages = pages.map((p) => ({ ...p, refresh: p.connections?.some((c) => c.kind === 'key' && c.service === service) ? undefined : p.refresh, connections: p.connections?.map((c) => (c.kind === 'key' && c.service === service ? { ...c, approved: false, savedKey: false } : c)) }));
      publish();
      return listSavedKeys();
    },
  };
  function noLive() { return { ok: false as const, message: 'The workbench has no network; this page shows saved numbers.' }; }
  function delay(ms = 350) { return new Promise((r) => setTimeout(r, ms)); }
  function listSavedKeys(): SavedPageKey[] {
    return [...savedServices.entries()].map(([service, address]) => ({
      service, address,
      usedBy: pages.filter((p) => p.connections?.some((c) => c.kind === 'key' && c.service === service && c.approved)).map((p) => ({ id: p.id, name: p.name })),
    }));
  }
}

/** The built-in Office row, as main lists it. */
const OFFICE_PAGE: PageDocument = { ...OFFICE_PAGE_SUMMARY, html: '', data: null };
