import { seedPages } from '../fixtures/pages';
import { seedSitePages } from '../fixtures/site-pages';
import { kitPiecesPage } from '../fixtures/kit-pieces-page';
import { createMapleHouse } from '../fixtures/home-page';
import {
  AUTOMATIONS_PAGE_SUMMARY,
  OFFICE_PAGE_SUMMARY,
  INBOX_PAGE_SUMMARY,
  PAGE_INBOX_REFUSED,
  type PagesBridge,
  type PageDocument,
  type PageSummary,
  type SavedPageKey,
} from '../../../../shared/pages-types';

// Workbench fake: window.claude.pages.

/** Scenario-specific in-memory pages. Pins publish like the real host. */
export function createPagesMock(scenario: string): PagesBridge {
  const empty = scenario === 'empty';
  const site = scenario === 'site';
  const house = createMapleHouse();
  // Office is built in, so listed in every scenario. Unpinned: a fourth pinned header button re-packs the
  // session strip under a journey's click.
  // Automations is built in too, listed like Office (not on the public-site pictures).
  let pages: PageDocument[] = [OFFICE_PAGE, ...(site ? [] : [AUTOMATIONS_PAGE]), ...(empty ? [] : site ? seedSitePages() : seedPages())];
  // `?pagesForeign=1`: the Work board page came from someone else, so its program's first-open card shows the
  // "Not reviewed" warning and tick. Off otherwise, so other pictures of that card are unchanged.
  if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('pagesForeign') === '1') pages = pages.map((p) => (p.id === 'page-work-board' ? { ...p, foreign: true as const } : p));
  // `?pagesKit=1` also lists the kit showcase (fixtures/kit-pieces-page.ts); another value opens that section
  // first at phone width.
  const pagesKit = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('pagesKit') : null;
  if (pagesKit && !site) pages = [...pages, kitPiecesPage(pagesKit === '1' ? null : pagesKit)];
  // Built in like Office. `?inbox=1` pins it, as the app does on first run; unpinned otherwise, so other pictures keep
  // their header.
  if (!site) pages = [{ ...INBOX_PAGE_SUMMARY, pinned: typeof location !== 'undefined' && !!new URLSearchParams(location.search).get('inbox'), html: '', data: null }, ...pages];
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
    // A made-up waiting list, for a page allowed to see it.
    inbox: async (id) => (pages.find((p) => p.id === id)?.connections?.some((c) => c.kind === 'inbox' && c.approved)
      ? { ok: true as const, items: [{ title: 'Which photo goes on the club banner?', kind: 'question' as const, job: null, project: 'Garden planner', waitingSince: new Date(Date.now() - 3_600_000).toISOString() }] }
      : { ok: false as const, reason: PAGE_INBOX_REFUSED.notAllowed }),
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
    approve: async (id, keys, addresses = {}, folders = {}) => {
      await delay();
      pages = pages.map((p) => {
        if (p.id !== id) return p;
        // A device takes the address the person allowed.
        const conns = (p.connections ?? []).map((c) => (c.kind === 'device' && addresses[c.id] ? { ...c, address: addresses[c.id] }
          // A folder line takes the folder chosen on the card (the practice token's folder).
          : c.kind === 'files' && folders[c.id] ? { ...c, folder: folders[c.id] === 'tok-family' ? '~/Pictures/Family' : folders[c.id] } : c));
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
    // Finishing Pages, step 1: opening records the site when the person said
    // not to ask again (nothing opens in the workbench); the bin forgets it.
    openWebsite: async (id, url, remember) => {
      if (remember && /^https?:/i.test(url)) {
        const host = new URL(url).hostname;
        pages = pages.map((p) => (p.id !== id || p.openSites?.includes(host) ? p : { ...p, openSites: [...(p.openSites ?? []), host] }));
        publish();
      }
      return { ok: true as const, pages: summaries() };
    },
    // Step 2 (files): the Choose folder window answers one practice folder; the
    // token stands for it the way main's would stand for a real path.
    chooseFolder: async () => ({ ok: true as const, token: 'tok-family', display: '~/Pictures/Family' }),
    // A small practice home for YouCoded's own file chooser (no real disk here).
    // A page's files: the workbench has no Open window, so a pick or save comes back as an ask
    // for YouCoded's own chooser, the way it does for a phone; a choice reads back practice text.
    files: async (_id, req) => {
      await delay(80);
      if (req.op === 'pick' || req.op === 'saveAs') {
        return { ok: true as const, op: req.op, ask: { id: 'ask-1', kind: req.op === 'pick' ? 'open' as const : 'save' as const, types: req.types, ...(req.op === 'saveAs' ? { suggestedName: req.suggestedName } : {}) } };
      }
      if (req.op === 'choose') return { ok: true as const, op: req.op, files: [{ handle: `h-${req.file}`, name: req.file, size: 41230 }] };
      if (req.op === 'read') return { ok: true as const, op: req.op, data: 'Month,Spent\nOctober,1240\n', encoding: 'text' as const };
      if (req.op === 'recent') return { ok: true as const, op: req.op, files: [] };
      return { ok: true as const, op: req.op };
    },
    listFolder: async (_id: string, _ask: string, folder: string) => {
      // Dates a few days back from now, so the Changed column reads naturally.
      const ago = (days: number, h = 10) => new Date(Date.now() - days * 86_400_000 - h * 3_600_000).toISOString();
      // A soft two-colour picture per photo, standing in for a real thumbnail.
      const thumb = (a: string, b: string) => `data:image/svg+xml;utf8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 30"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="${a}"/><stop offset="1" stop-color="${b}"/></linearGradient></defs><rect width="40" height="30" fill="url(#g)"/><circle cx="29" cy="9" r="4" fill="#fff" opacity=".6"/><path d="M0 30 L14 14 L24 24 L30 18 L40 28 V30Z" fill="#000" opacity=".25"/></svg>`)}`;
      const pal = [['#f6a96b', '#c4547a'], ['#7ec8e3', '#3a6ea5'], ['#9bd77e', '#3e8d5a'], ['#f5d76e', '#e08e45'], ['#c39be3', '#6a4c93'], ['#f28b82', '#b23a48']];
      const photos = Array.from({ length: 24 }, (_, i) => ({ name: `IMG_${2401 + i}.jpg`, kind: 'file' as const, size: 2_100_000 + i * 73_000, modified: ago(i * 2), thumb: thumb(pal[i % 6][0], pal[i % 6][1]) }));
      const tree: Record<string, Array<{ name: string; kind: 'folder' | 'file'; size?: number; modified?: string; thumb?: string }>> = {
        '': [{ name: 'Desktop', kind: 'folder' }, { name: 'Documents', kind: 'folder' }, { name: 'Downloads', kind: 'folder' }, { name: 'Pictures', kind: 'folder' }, { name: 'notes.txt', kind: 'file', size: 2140, modified: ago(1) }],
        Documents: [{ name: 'Budgets', kind: 'folder' }, { name: 'Recipes', kind: 'folder' }, { name: 'Lease 2026.pdf', kind: 'file', size: 482113, modified: ago(40) }, { name: 'Taxes 2025.xlsx', kind: 'file', size: 88230, modified: ago(200) }],
        'Documents/Budgets': [
          { name: 'Receipts', kind: 'folder' }, { name: 'Archive', kind: 'folder' },
          { name: 'Budget 2026.xlsx', kind: 'file', size: 41230, modified: ago(0, 2) }, { name: 'Budget 2025.xlsx', kind: 'file', size: 39811, modified: ago(300) },
          { name: 'Budget 2024.xlsx', kind: 'file', size: 37120, modified: ago(660) }, { name: 'Bills.csv', kind: 'file', size: 3120, modified: ago(3) },
          { name: 'Groceries by week.csv', kind: 'file', size: 9800, modified: ago(5) }, { name: 'Holiday savings.xlsx', kind: 'file', size: 15400, modified: ago(12) },
          { name: 'Car loan payments.csv', kind: 'file', size: 4200, modified: ago(20) }, { name: 'Utilities 2026.csv', kind: 'file', size: 6100, modified: ago(8) },
          { name: 'Subscriptions.xlsx', kind: 'file', size: 12100, modified: ago(30) }, { name: 'Notes about the budget.docx', kind: 'file', size: 18200, modified: ago(9) },
        ],
        Pictures: [{ name: 'Family', kind: 'folder' }, { name: 'Screenshots', kind: 'folder' }, ...photos],
      };
      await delay(150);
      return { ok: true as const, entries: tree[folder] ?? [] };
    },
    setFolder: async (id, connectionId, token) => {
      const display = token === 'tok-family' ? '~/Pictures/Family' : token;
      pages = pages.map((p) => (p.id !== id ? p : { ...p, connections: (p.connections ?? []).map((c) => (c.id === connectionId ? { ...c, folder: display } : c)) }));
      publish();
      return summaries();
    },
    forgetFile: async (id, connectionId, fileId) => {
      pages = pages.map((p) => (p.id !== id ? p : { ...p, connections: (p.connections ?? []).map((c) => (c.id === connectionId ? { ...c, remembered: (c.remembered ?? []).filter((f) => f.id !== fileId) } : c)) }));
      publish();
      return summaries();
    },
    // The page's assistant (pages-finish step 3): the practice conversation's two requests as versions, and Put
    // back saving "now" first, as main does. No real files move here.
    assistantChats: async () => [],
    versions: async (id) => ({ ok: true as const, versions: practiceVersions(id) }),
    restoreVersion: async (id, at) => {
      const list = practiceVersions(id);
      if (!list.some((v) => v.at === at)) return { ok: false as const, message: 'That version is no longer saved.' };
      const saved = { at: Date.now(), label: `Before putting back a version at ${new Date().toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' })}`, change: 'both' as const };
      practiceVersionsByPage.set(id, [saved, ...list]);
      return { ok: true as const, versions: practiceVersionsByPage.get(id)! };
    },
    // Delete page: the page leaves the list, and the automations chosen for deletion go with it.
    deletePage: async (id, deleteAutomations) => {
      const autos = (window as unknown as { claude?: { automations?: { remove(id: string): Promise<unknown> } } }).claude?.automations;
      for (const a of deleteAutomations) await autos?.remove(a);
      pages = pages.filter((p) => p.id !== id);
      publish();
      return summaries();
    },
    forgetOpenSite: async (id, site) => {
      pages = pages.map((p) => (p.id !== id ? p : { ...p, openSites: (p.openSites ?? []).filter((s) => s !== site) }));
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
/** The built-in Automations row. */
const AUTOMATIONS_PAGE: PageDocument = { ...AUTOMATIONS_PAGE_SUMMARY, html: '', data: null };

// The page's assistant's practice versions (pages-finish step 3): before each of the practice chat's two requests
// (fixtures/bubbles/page-money-cc.jsonl), newest first.
const practiceVersionsByPage = new Map<string, Array<{ at: number; label: string; change: 'page' | 'data' | 'both' | null }>>();
function practiceVersions(id: string) {
  let list = practiceVersionsByPage.get(id);
  if (!list) {
    const t = new Date(); t.setHours(14, 14, 0, 0);
    list = [
      { at: t.getTime(), label: 'let me add a note to each bill', change: 'page' as const },
      { at: t.getTime() - 4 * 60_000, label: 'move my netflix bill to the 15th', change: 'data' as const },
    ];
    practiceVersionsByPage.set(id, list);
  }
  return list;
}
