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
  // Office is built in, so it is listed in every scenario — even the empty one.
  // Unpinned, as a new install has it: pinning it filled the header's fourth slot,
  // and the resume journey's All Sessions click then raced the session strip
  // re-packing under verify.sh's load (failed 2 of 4 runs, 2026-09-28).
  let pages: PageDocument[] = [OFFICE_PAGE, ...(empty ? [] : site ? seedSitePages() : seedPages())];
  // `?pagesKit=1`: the Pages kit's showcase page is listed too (fixtures/kit-pieces-page.ts), so every
  // kit piece can be photographed; any other value opens that section first at phone width
  // (`?pagesKit=controls`). WHY only on request: the Pages list on every other screen keeps its cards.
  const pagesKit = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('pagesKit') : null;
  if (pagesKit && !site) pages = [...pages, kitPiecesPage(pagesKit === '1' ? null : pagesKit)];
  // `?pagesMenu=kind` (with `?pagesKit=1`): the Kit pieces page opens with its Meal dropdown open, so
  // the page kit's own dropdown list (page-kit.ts PAGE_KIT_JS) can be photographed open. WHY the kit
  // page: the Week planner sample that used to show it was removed (2026-10-16).
  if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('pagesMenu') === 'kind') {
    pages = pages.map((p) => (p.id !== 'page-kit-pieces' ? p : { ...p, data: { ...((p.data as Record<string, unknown> | null) ?? {}), demoMenu: 'k-meal' } }));
  }
  // `?pagesHome=connected` opens the Home page already allowed, so its running state is a screen of
  // its own; `?pagesHome=refused` puts a website in the address box, so the refusal is one too.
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
  // One key is saved from the start (Trip board uses it), so the Weather page
  // can show "Uses your saved OpenWeather key".
  const savedServices = new Map<string, string>(empty || site ? [] : [['OpenWeather', 'api.openweathermap.org']]);
  const subs = new Set<(p: PageSummary[]) => void>();
  const summaries = () => pages.map(({ html: _html, data: _data, ...rest }) => rest);
  const publish = () => subs.forEach((cb) => cb(summaries()));
  return {
    list: async () => summaries(),
    get: async (id) => {
      const page = pages.find((p) => p.id === id);
      // WHY (2026-10-21, `shoot --check` failed once under heavy load, then passed): the `#menu-open` screen opens the
      // kit's dropdown INSIDE the page frame on the frame's load event, after the screen already counts as showing. A
      // busy machine let the check press Escape before the list was open, so Escape closed the whole page. The screen's
      // `frameReady` waits for the list; this hold waits for the page to say it has the keyboard, so Escape goes to the list.
      // WHY the app gives the focus (2026-12-16): Chrome refuses it to a sandboxed page nobody has pressed in yet, however
      // often the page asks, so waiting for the page to take it ran out every time. A person's press gives it the same way.
      if (id === 'page-kit-pieces' && (page?.data as { demoMenu?: string } | null)?.demoMenu) {
        const w = window as unknown as { __shootInflight?: number; __shootHoldUntil?: number };
        if (typeof w.__shootInflight === 'number') {
          w.__shootInflight += 1;
          // WHY 30 s, not 8 (2026-10-22): this hold ends the moment the page has the keyboard, so the long cap only matters on a very busy machine.
          w.__shootHoldUntil = performance.now() + 30000;
          // (Merge: this replaces master's 2026-12-16 focus-on-load hand-off, which the paragraph below explains loses the focus.)
          // WHY the app gives the focus when the PAGE asks, and the hold ends when the page says it has the keyboard
          // (2026-12-18, the flake's cause, reproduced 3/3 by focusing the frame the moment it was inserted): a focus given
          // before the sandboxed page's own document has replaced the frame's first blank one is lost — this side still sees
          // the frame focused (the old "until activeElement is the IFRAME" ended here), the page never gets the keyboard, and
          // its list stays open with the keyboard on its body for the whole 30 s. The page asks only once it has loaded and
          // only while it lacks the keyboard (kit-pieces-page.ts), so this never blurs a frame whose list holds the keyboard.
          // WHY blur first: focusing an element that is already focused does nothing, and a lost focus looks focused here.
          // WHY at most every 500 ms: the page asks every 100 ms, so an ask already on its way when the focus arrives must not
          // blur the frame again (that would close the list it just opened); a real loss is still answered half a second later.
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
    // Page data lives for the tab: reopen the page and it is still there, which
    // is exactly what the real store gives across app restarts and devices.
    setData: async (id, data) => {
      if (!pages.some((p) => p.id === id)) return { ok: false, message: 'This page is no longer in your library.' };
      pages = pages.map((p) => (p.id === id ? { ...p, data } : p));
      return { ok: true };
    },
    // The workbench never reaches the network: every fixture page's numbers are
    // baked in. The door still answers, so a page that calls it gets an honest
    // refusal rather than a promise that never settles.
    // The one exception: an allowed device connection is answered by the
    // made-up house, so the Home page can be operated end to end.
    // Plaid (finance dashboard): the practice app has no banks to sign in to. Reading balances answers "not set up"
    // so the Money page keeps its made-up numbers quietly; connecting says why nothing opens.
    plaid: async (_id, req) => (req?.op === 'connect' || req?.op === 'reconnect'
      ? { ok: false as const, op: req.op, code: 'UNSUPPORTED', message: 'The practice app cannot sign in to banks. Try this in YouCoded on your computer.' }
      : { ok: false as const, op: req?.op ?? 'status', code: 'NO_KEYS', message: 'No Plaid keys in the practice app.' }),
    // Programs (spec 2026-10-16): the practice app runs nothing on anyone's computer. It answers a canned,
    // clearly-labelled result so a page's "Run" button can be operated end to end.
    runProgram: async (_id, file, input) => ({ ok: true as const, output: JSON.stringify({ practice: true, file, inputBytes: input.length }), exitCode: 0 }),
    stopPrograms: async () => ({ ok: true as const }),
    fetch: async (id, req) => {
      const page = pages.find((p) => p.id === id);
      const device = page?.connections?.find((c) => c.kind === 'device' && c.approved);
      if (device && device.kind === 'device' && req.url.startsWith(`http://${device.address}/`)) {
        // WHY: the screenshot tool waits for requests in flight before it
        // takes a picture, but it only counts window.fetch — these pretend
        // answers never touch it, so under load a Home page screen was shot
        // still "Loading your rooms…" and two different screens came out as
        // the same picture (shoot --check LOOK-ALIKE, 2026-10-03). Counting
        // them makes the tool wait for the page's data like any other.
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
    // No practice page has a live socket or camera video: these answer as a device that isn't there.
    socketOpen: async () => noLive(),
    socketSend: async () => noLive(),
    socketClose: async () => ({ ok: true as const }),
    socketPing: async () => noLive(),
    videoStart: async () => noLive(),
    videoStop: async () => ({ ok: true as const }),
    videoPing: async () => noLive(),
    onSocketEvent: () => () => {},
    onChanged: (cb) => { subs.add(cb); return () => { subs.delete(cb); }; },
    // ── Phase 2 (connections) — no backend yet; mock-only.ts carries the rows ──
    // Allow: every waiting line becomes approved, a pasted key becomes a saved
    // key, and the page gets its first "Updated just now".
    approve: async (id, keys, addresses = {}) => {
      await delay();
      pages = pages.map((p) => {
        if (p.id !== id) return p;
        // A device takes the address the person allowed (home-device deck,
        // Q-address), exactly as the real store records it.
        const conns = (p.connections ?? []).map((c) => (c.kind === 'device' && addresses[c.id] ? { ...c, address: addresses[c.id] } : c));
        for (const c of conns) {
          if ((c.kind === 'key' || c.kind === 'device') && keys[c.id] && keys[c.id] !== 'saved') savedServices.set(c.service, c.address);
        }
        // Allowing (or dismissing "code changed") records the current code too.
        return { ...p, codeChanged: false, connections: conns.map((c) => ({ ...c, approved: true, ...(c.kind === 'key' || c.kind === 'device' ? { savedKey: true } : {}) })), refresh: p.refresh ?? (conns.some((c) => c.kind !== 'session') ? { at: new Date().toISOString(), failed: false } : undefined) };
      });
      publish();
      return { ok: true, pages: summaries() };
    },
    // Remove: the line stays listed but goes back to waiting, so the page asks
    // again next time it opens (deck S-remove).
    removeConnection: async (id, connectionId) => {
      pages = pages.map((p) => (p.id !== id ? p : { ...p, refresh: undefined, connections: (p.connections ?? []).map((c) => (c.id === connectionId ? { ...c, approved: false } : c)) }));
      publish();
      return summaries();
    },
    // Refresh always succeeds here, so a failed page can be seen recovering.
    refresh: async (id) => {
      await delay(900);
      pages = pages.map((p) => (p.id === id ? { ...p, refresh: { at: new Date().toISOString(), failed: false } } : p));
      publish();
      return summaries();
    },
    savedKeys: async () => listSavedKeys(),
    // A key is service AND address, so the workbench deletes by both — the real
    // store cannot offer one page's key to another page's host.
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

/** The built-in Office page as the pages list carries it — the same row main lists. */
const OFFICE_PAGE: PageDocument = { ...OFFICE_PAGE_SUMMARY, html: '', data: null };
