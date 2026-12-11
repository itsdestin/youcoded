// Task 18: the wall registry. What this pins: capability tokens (two live tokens never serve each other's bytes),
// identical 404s for every kind of miss, the header snapshot including `sandbox`, the caps and the time limit, and
// that a window can only close what it opened.
import { describe, it, expect } from 'vitest';
import { createWallRegistry } from '../../src/main/wall/wall-registry';
import * as wallPolicy from '../../src/main/wall/wall-policy';
import { WALL_POLICIES, HTML_PREVIEW_WALL_CSP, PAGE_WALL_CSP } from '../../src/main/wall/wall-policy';
import { HTML_PREVIEW_CSP } from '../../src/renderer/components/artifact-views/html-preview-csp';

const A = 'window:1', B = 'window:2';
const text = (b: Buffer | string) => (typeof b === 'string' ? b : b.toString('utf8'));
const must = <T extends { ok: boolean }>(r: T): Extract<T, { ok: true }> => { expect(r.ok).toBe(true); return r as Extract<T, { ok: true }>; };

describe('tokens', () => {
  it('are 128 random bits as lowercase hex, and each open is a new one', () => {
    const r = createWallRegistry();
    const a = must(r.open({ kind: 'page', document: '<p>a</p>', ownerKey: A }));
    const b = must(r.open({ kind: 'page', document: '<p>a</p>', ownerKey: A }));
    expect(a.token).toMatch(/^[0-9a-f]{32}$/);
    expect(a.token).not.toBe(b.token);
    expect(a.url).toBe(`ycwall://${a.token}/`);
  });
  it('two live tokens never serve each other\'s bytes', () => {
    const r = createWallRegistry();
    const a = must(r.open({ kind: 'page', document: 'DOC-A', ownerKey: A }));
    const b = must(r.open({ kind: 'html-preview', document: 'DOC-B', ownerKey: B }));
    expect(text(r.serve(a.token).body)).toBe('DOC-A');
    expect(text(r.serve(b.token).body)).toBe('DOC-B');
  });
});

describe('misses', () => {
  it('unknown, closed, wrong-path and expired tokens answer the SAME 404, header for header', () => {
    let t = 0;
    const r = createWallRegistry({ now: () => t });
    const closed = must(r.open({ kind: 'page', document: 'x', ownerKey: A }));
    r.close(closed.token);
    const expired = must(r.open({ kind: 'page', document: 'x', ownerKey: A }));
    const live = must(r.open({ kind: 'page', document: 'x', ownerKey: A }));
    t = WALL_POLICIES.page.unfetchedTtlMs + 1;
    const misses = [r.serve('deadbeef'), r.serve(closed.token), r.serve(expired.token), r.serve(live.token, '/favicon.ico')];
    // `live` expired too (never fetched), so serve() above already dropped it; the point is every miss is identical.
    for (const m of misses) { expect(m.status).toBe(404); expect(m).toEqual(misses[0]); }
    expect(misses[0].headers['Content-Security-Policy']).toBeUndefined();
  });
  it('a stray path does not use up a fetch (a favicon probe cannot burn a one-shot token)', () => {
    const r = createWallRegistry({ policies: { ...WALL_POLICIES, page: { ...WALL_POLICIES.page, refetchWhileOpen: false } } });
    const a = must(r.open({ kind: 'page', document: 'x', ownerKey: A }));
    expect(r.serve(a.token, '/favicon.ico').status).toBe(404);
    expect(r.serve(a.token).status).toBe(200);
  });
});

describe('what a good answer carries', () => {
  it('the kind\'s own policy as headers, with `sandbox` inside the Content-Security-Policy', () => {
    const r = createWallRegistry();
    const page = r.serve(must(r.open({ kind: 'page', document: '<p>', ownerKey: A })).token);
    expect(page.status).toBe(200);
    expect(page.headers['Content-Security-Policy']).toBe(PAGE_WALL_CSP);
    expect(page.headers['Content-Security-Policy']).toMatch(/^sandbox allow-scripts allow-forms;/);
    expect(page.headers['Content-Security-Policy']).not.toContain('allow-same-origin');
    expect(page.headers).toMatchObject({ 'X-Content-Type-Options': 'nosniff', 'Cross-Origin-Resource-Policy': 'same-origin', 'Referrer-Policy': 'no-referrer', 'Cache-Control': 'no-store', 'Content-Type': 'text/html; charset=utf-8' });
    expect(page.headers['Permissions-Policy']).toContain('camera=()');
    const prev = r.serve(must(r.open({ kind: 'html-preview', document: '<p>', ownerKey: A })).token);
    expect(prev.headers['Content-Security-Policy']).toBe(HTML_PREVIEW_WALL_CSP);
    expect(prev.headers['Content-Security-Policy']).toMatch(/^sandbox allow-scripts allow-popups allow-forms;/);
  });
  it('the preview header is the preview\'s own policy, except that a data: frame stays refused as it is today', () => {
    expect(HTML_PREVIEW_WALL_CSP.replace(/^sandbox [^;]+; /, '')).toBe(HTML_PREVIEW_CSP.replace('frame-src https: data: blob:', 'frame-src https: blob:'));
  });
  it('a page\'s header can only be as loose as its meta can ever be: no network, no frames, no forms, no base', () => {
    for (const d of ["connect-src 'none'", "frame-src 'none'", "form-action 'none'", "base-uri 'none'", "default-src 'none'"]) expect(PAGE_WALL_CSP).toContain(d);
  });
});

describe('one-shot and reload', () => {
  it('strict one-shot (when a kind asks for it): the second fetch of a token is the same 404 as an unknown token', () => {
    const r = createWallRegistry({ policies: { ...WALL_POLICIES, page: { ...WALL_POLICIES.page, refetchWhileOpen: false } } });
    const a = must(r.open({ kind: 'page', document: 'x', ownerKey: A }));
    expect(r.serve(a.token).status).toBe(200);
    expect(r.serve(a.token)).toEqual(r.serve('deadbeef'));
  });
  it('as shipped (refetchWhileOpen), a frame that reloads itself still gets its document while the token is open, and not after it is closed', () => {
    const r = createWallRegistry();
    const a = must(r.open({ kind: 'page', document: 'x', ownerKey: A }));
    expect(r.serve(a.token).status).toBe(200);
    expect(r.serve(a.token).status).toBe(200);
    r.close(a.token);
    expect(r.serve(a.token).status).toBe(404);
  });
});

describe('caps, time and owners', () => {
  it('refuses a document over 8 MB and a 33rd live document in one window (another window is unaffected)', () => {
    const r = createWallRegistry();
    expect(r.open({ kind: 'page', document: 'x'.repeat(8 * 1024 * 1024 + 1), ownerKey: A })).toMatchObject({ ok: false, code: 'TOO_BIG' });
    expect(r.open({ kind: 'page', document: 'x'.repeat(8 * 1024 * 1024), ownerKey: A }).ok).toBe(true);
    r.closeOwner(A);
    for (let i = 0; i < 32; i++) must(r.open({ kind: 'page', document: 'x', ownerKey: A }));
    expect(r.open({ kind: 'page', document: 'x', ownerKey: A })).toMatchObject({ ok: false, code: 'TOO_MANY' });
    expect(r.open({ kind: 'page', document: 'x', ownerKey: B }).ok).toBe(true);
  });
  it('size counts bytes, not characters', () => {
    const r = createWallRegistry();
    expect(r.open({ kind: 'page', document: 'é'.repeat(4 * 1024 * 1024 + 1), ownerKey: A })).toMatchObject({ ok: false, code: 'TOO_BIG' });
  });
  it('waits five minutes for the first fetch, then lives until closed', () => {
    let t = 0;
    const r = createWallRegistry({ now: () => t });
    const never = must(r.open({ kind: 'page', document: 'x', ownerKey: A }));
    const used = must(r.open({ kind: 'page', document: 'x', ownerKey: A }));
    expect(r.serve(used.token).status).toBe(200);
    t = 5 * 60_000 + 1;
    expect(r.serve(never.token).status).toBe(404);
    expect(r.serve(used.token).status).toBe(200);
    expect(r.liveCount(A)).toBe(1);
  });
  it('a window closes only its own tokens; closeOwner clears the lot', () => {
    const r = createWallRegistry();
    const a = must(r.open({ kind: 'page', document: 'x', ownerKey: A }));
    expect(r.close(a.token, B)).toBe(false);
    expect(r.serve(a.token).status).toBe(200);
    expect(r.close(a.token, A)).toBe(true);
    must(r.open({ kind: 'page', document: 'x', ownerKey: A })); must(r.open({ kind: 'page', document: 'x', ownerKey: A })); must(r.open({ kind: 'page', document: 'x', ownerKey: B }));
    expect(r.closeOwner(A)).toBe(2);
    expect(r.liveCount()).toBe(1);
  });
  it('refuses a kind it does not know and a missing owner', () => {
    const r = createWallRegistry();
    expect(r.open({ kind: 'evil' as never, document: 'x', ownerKey: A })).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(r.open({ kind: 'page', document: 'x', ownerKey: '' })).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
  });
});

describe('the overall ceiling (review 3, finding 7)', () => {
  it('many owners together cannot hold more documents than the whole registry allows, and room returns when one closes', () => {
    const r = createWallRegistry({ limits: { maxLive: 5, maxBytes: 1_000_000 } });
    const opened = [1, 2, 3, 4, 5].map((i) => must(r.open({ kind: 'page', document: 'x', ownerKey: `client:${i}` })));
    expect(r.open({ kind: 'page', document: 'x', ownerKey: 'client:6' })).toMatchObject({ ok: false, code: 'TOO_MANY' });
    r.close(opened[0].token);
    expect(r.open({ kind: 'page', document: 'x', ownerKey: 'client:6' }).ok).toBe(true);
  });
  it('many owners together cannot hold more bytes than the whole registry allows', () => {
    const r = createWallRegistry({ limits: { maxLive: 100, maxBytes: 1000 } });
    must(r.open({ kind: 'page', document: 'a'.repeat(600), ownerKey: 'client:1' }));
    expect(r.open({ kind: 'page', document: 'a'.repeat(600), ownerKey: 'client:2' })).toMatchObject({ ok: false, code: 'TOO_BIG' });
    expect(r.open({ kind: 'page', document: 'a'.repeat(300), ownerKey: 'client:2' }).ok).toBe(true);
  });
  it('the real ceiling is finite and above one owner\'s own cap', () => {
    const { WALL_TOTAL_LIMITS, WALL_POLICIES: P } = wallPolicy;
    expect(WALL_TOTAL_LIMITS.maxLive).toBeGreaterThan(P.page.maxLivePerOwner);
    expect(WALL_TOTAL_LIMITS.maxBytes).toBeGreaterThanOrEqual(P.page.maxBytes);
    expect(WALL_TOTAL_LIMITS.maxBytes).toBeLessThan(P.page.maxLivePerOwner * P.page.maxBytes);
  });
});
