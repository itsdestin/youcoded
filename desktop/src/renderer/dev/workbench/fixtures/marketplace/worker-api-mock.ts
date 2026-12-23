// Stand-in for the YouCoded Worker (install counts, thumbs, comments). The renderer reaches it with plain
// `fetch`, which the mock shim cannot intercept, so without this the workbench would hit production.
import { MARKETPLACE_API_HOST } from '../../../../state/marketplace-api-client';
import { FAKE_COMMENTS, FAKE_STATS, type FakeComment } from './catalog';

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

export function installWorkerApiMock(): void {
  // jsdom tests have no fetch.
  if (typeof window.fetch !== 'function') return;
  const realFetch = window.fetch.bind(window);
  // Mutable copies, so a posted comment or thumb shows at once.
  const comments: Record<string, FakeComment[]> = JSON.parse(JSON.stringify(FAKE_COMMENTS));
  const stats = JSON.parse(JSON.stringify(FAKE_STATS)) as typeof FAKE_STATS;
  const myVotes: Record<string, 'up' | 'down'> = {};

  window.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith(MARKETPLACE_API_HOST)) return realFetch(input, init);
    const path = url.slice(MARKETPLACE_API_HOST.length).split('?')[0];
    const method = (init?.method ?? 'GET').toUpperCase();

    if (path === '/stats' && method === 'GET') {
      // `?statsFail=1`: the totals read fails.
      if (new URLSearchParams(window.location.search).get('statsFail')) return new Response('down', { status: 503 });
      return json({ generated_at: Math.floor(Date.now() / 1000), plugins: stats, themes: { 'golden-sunbreak': { likes: 41, installs: 512 }, 'meadow-mist': { likes: 88, installs: 1240 }, 'halftone-dimension': { likes: 120, installs: 87 } } });
    }
    if (path.startsWith('/comments/') && method === 'GET') {
      const id = decodeURIComponent(path.slice('/comments/'.length));
      // `total` is the full visible count beside the 50-row page.
      const list = comments[id] ?? [];
      return json({ comments: list.slice(0, 50), total: list.length });
    }
    if (path === '/comments' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { plugin_id: string; text: string };
      const row: FakeComment = { id: `c${Date.now()}`, user_id: 'github:you', user_login: 'you', user_avatar_url: '', text: body.text, created_at: Math.floor(Date.now() / 1000) };
      (comments[body.plugin_id] ??= []).unshift(row);
      // `hidden` shows the "held for review" path.
      return json({ ok: true, id: row.id, hidden: false });
    }
    // One vote per viewer: re-voting replaces, `null` clears.
    if (path === '/thumbs' && method === 'POST') {
      const body = JSON.parse(String(init?.body ?? '{}')) as { plugin_id: string; value: 'up' | 'down' | null };
      const s = (stats[body.plugin_id] ??= { installs: 0, review_count: 0, rating: 0, thumbs_up: 0, thumbs_down: 0 });
      const previous = myVotes[body.plugin_id] ?? null;
      if (previous === 'up') s.thumbs_up -= 1;
      if (previous === 'down') s.thumbs_down -= 1;
      if (body.value === 'up') s.thumbs_up += 1;
      if (body.value === 'down') s.thumbs_down += 1;
      if (body.value === null) delete myVotes[body.plugin_id];
      else myVotes[body.plugin_id] = body.value;
      // The real route returns the new totals with the write.
      return json({ ok: true, vote: body.value, thumbs_up: s.thumbs_up, thumbs_down: s.thumbs_down });
    }
    // GET /thumbs/<id>: the viewer's own vote, so it stays lit after navigating away.
    if (path.startsWith('/thumbs/') && method === 'GET') {
      const id = decodeURIComponent(path.slice('/thumbs/'.length));
      // Totals ride the read, as on the real route.
      const s = stats[id];
      return json({ vote: myVotes[id] ?? null, thumbs_up: s?.thumbs_up ?? 0, thumbs_down: s?.thumbs_down ?? 0 });
    }
    if (path === '/installs' && method === 'POST') return json({ ok: true });
    if (path === '/health') return json({ ok: true });
    return json({ error: `workbench: no fake for ${method} ${path}` }, 404);
  };
}
