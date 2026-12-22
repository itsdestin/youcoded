import * as fs from 'fs';
import * as path from 'path';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import { WebFetchTool, __setWebFetchTestHooks, looksJsRendered, resolveFragment, stripToText } from '../src/main/harness/tools/web-fetch';
import { truncateOutput, composeNotice } from '../src/main/harness/tools/truncate';

// Budgets measure CPU TIME, not wall clock: each pins that a quadratic path did not run, and
// wall time under a parallel suite failed healthy code.
const cpuMs = (): number => {
  const { user, system } = process.cpuUsage();
  return (user + system) / 1000;
};


const ctx = () => ({ sessionId: 's', cwd: 'C:\\proj', signal: new AbortController().signal, readRegistry: new Map(), todos: [] as any[] });
const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
const html = (body: string) => new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });

// vitest-config.html delivers content by client-side JS (the false-negative page);
// asyncio.html is server-rendered with a near-identical extraction ratio, so a threshold
// tweak cannot fix one and break the other.
const fixture = (n: string) => fs.readFileSync(path.join(__dirname, 'fixtures', 'web', n), 'utf8');

// Shared stub-and-execute helper (task 11 brief: reuse the existing test-hooks
// pattern under one name instead of repeating the two-line stub at every call site).
const fetchWith = async (body: string, url = 'https://example.com/deep') => {
  __setWebFetchTestHooks({ lookup: publicLookup, fetchImpl: async () => html(body) });
  return WebFetchTool.execute({ url } as any, ctx());
};

// Reset the injected hooks after every test so lookup/fetch state can't leak
// between cases (a stubbed fetch bleeding into the next test would be a silent lie).
afterEach(() => __setWebFetchTestHooks({}));

describe('WebFetch redirects and the Ask-first website question', () => {
  const redirect = (to: string) => new Response(null, { status: 302, headers: { location: to } });
  it('a redirect to a different website is refused and names that site (so it gets its own question)', async () => {
    const fetchImpl = vi.fn(async (u: string) => (u.includes('a.example') ? redirect('https://b.example/x') : html('hi')));
    __setWebFetchTestHooks({ lookup: publicLookup, fetchImpl: fetchImpl as any });
    const r = await WebFetchTool.execute({ url: 'https://a.example/' } as any, ctx());
    expect(r.isError).toBe(true);
    expect(r.text).toContain('b.example');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
  it('a redirect within the same website (www folded, same host) still works', async () => {
    const fetchImpl = vi.fn(async (u: string) => (u === 'https://a.example/' ? redirect('https://www.a.example/y') : html('<html><body><p>done</p></body></html>')));
    __setWebFetchTestHooks({ lookup: publicLookup, fetchImpl: fetchImpl as any });
    const r = await WebFetchTool.execute({ url: 'https://a.example/' } as any, ctx());
    expect(r.isError).toBeFalsy();
  });
});

describe('WebFetch', () => {
  it('settles a user Stop during pending DNS without dispatching HTTP', async () => {
    const controller = new AbortController();
    let entered!: () => void;
    let release!: (value: Awaited<ReturnType<typeof publicLookup>>) => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const dns = new Promise<Awaited<ReturnType<typeof publicLookup>>>(resolve => { release = resolve; });
    const fetchMock = vi.fn(async () => html('not reached'));
    __setWebFetchTestHooks({ lookup: () => { entered(); return dns; }, fetchImpl: fetchMock });
    const work = WebFetchTool.execute({ url: 'https://pending.example/' } as any, { ...ctx(), signal: controller.signal });
    try {
      await started;
      controller.abort();
      await new Promise<void>(resolve => setImmediate(resolve));
      const result = await Promise.race([work, Promise.resolve(null)]);
      expect(result).toMatchObject({ isError: true });
      expect(result?.text).toMatch(/canceled/i);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally { release(await publicLookup()); await work; }
  });
  it('extracts an article to markdown', async () => {
    __setWebFetchTestHooks({ lookup: publicLookup, fetchImpl: async () => html(
      '<html><head><title>Docs</title></head><body><nav>junk nav</nav><article><h1>API Guide</h1><p>' + 'Real content. '.repeat(40) + '</p></article></body></html>',
    ) });
    const r = await WebFetchTool.execute({ url: 'https://example.com/docs' } as any, ctx());
    expect(r.isError).toBeUndefined();
    expect(r.text).toContain('API Guide');
    expect(r.text).not.toContain('junk nav');       // Readability stripped chrome
    expect(r.text).toContain('Source: https://example.com/docs'); // D-6: the header is the source URL only
  });
  it('passes plain text / json through', async () => {
    __setWebFetchTestHooks({ lookup: publicLookup, fetchImpl: async () => new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } }) });
    const r = await WebFetchTool.execute({ url: 'https://example.com/api' } as any, ctx());
    expect(r.text).toContain('"ok":true');
  });
  it('refuses binaries honestly', async () => {
    __setWebFetchTestHooks({ lookup: publicLookup, fetchImpl: async () => new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]), { status: 200, headers: { 'content-type': 'application/pdf' } }) });
    const r = await WebFetchTool.execute({ url: 'https://example.com/f.pdf' } as any, ctx());
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/application\/pdf/);
  });
  it('surfaces HTTP errors with the status', async () => {
    __setWebFetchTestHooks({ lookup: publicLookup, fetchImpl: async () => new Response('nope', { status: 404 }) });
    const r = await WebFetchTool.execute({ url: 'https://example.com/missing' } as any, ctx());
    expect(r.isError).toBe(true);
    expect(r.text).toContain('404');
  });
  it('blocks private targets via the net-guard (integration)', async () => {
    __setWebFetchTestHooks({ lookup: async () => [{ address: '10.0.0.5', family: 4 }], fetchImpl: async () => html('x') });
    const r = await WebFetchTool.execute({ url: 'https://internal.corp/secrets' } as any, ctx());
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/private|internal/i);
  });
  // WHY: ask-first-per-website means the permission subject is the site, not the full address.
  it('permissionSubject is the site, not the full url', () => {
    expect(WebFetchTool.permissionSubject({ url: 'https://a.b/c' } as any)).toBe('a.b');
  });

  // --- edge tests ---

  it('always emits the Source: line pointing at the final URL', async () => {
    __setWebFetchTestHooks({ lookup: publicLookup, fetchImpl: async () => html(
      '<html><head><title>Docs</title></head><body><article><h1>API Guide</h1><p>' + 'Real content. '.repeat(40) + '</p></article></body></html>',
    ) });
    const r = await WebFetchTool.execute({ url: 'https://example.com/docs' } as any, ctx());
    expect(r.text).toContain('Source: https://example.com/docs');
  });

  // --- DoS complexity-guard tests (CRITICAL: main-thread freeze) ---

  it('degrades hostile DOM depth to plain text WITHOUT reaching Readability', async () => {
    // 5000-deep nesting would freeze Readability for seconds: the O(n) pre-check must reject it
    // first. A rejected page degrades to tag-stripped text; the spy proves no parse ran.
    const parseSpy = vi.spyOn(Readability.prototype, 'parse');
    const deep = '<html><body>' + '<div>'.repeat(5000) + 'x' + '</div>'.repeat(5000) + '</body></html>';
    __setWebFetchTestHooks({ lookup: publicLookup, fetchImpl: async () => html(deep) });
    const t0 = cpuMs();
    const r = await WebFetchTool.execute({ url: 'https://example.com/deep' } as any, ctx());
    const elapsed = cpuMs() - t0;
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/too large or deeply nested/);
    expect(r.text).toContain('simplified extraction');
    expect(parseSpy).not.toHaveBeenCalled();
    // If Readability had run, this would be many seconds; the guard keeps it tiny.
    expect(elapsed).toBeLessThan(1000);
    parseSpy.mockRestore();
  });

  it('degrades a high tag count (huge table / anchor list) WITHOUT reaching Readability', async () => {
    // ~40k tags, far past MAX_TAGS: breadth, not depth.
    const parseSpy = vi.spyOn(Readability.prototype, 'parse');
    const wide = '<html><body><table>' + '<tr><td>x</td></tr>'.repeat(20000) + '</table></body></html>';
    __setWebFetchTestHooks({ lookup: publicLookup, fetchImpl: async () => html(wide) });
    const r = await WebFetchTool.execute({ url: 'https://example.com/wide' } as any, ctx());
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/too large or deeply nested/);
    expect(r.text).toContain('simplified extraction');
    expect(parseSpy).not.toHaveBeenCalled();
    parseSpy.mockRestore();
  });

  it('lets a normal article through the guard (depth/tags well under caps)', async () => {
    // Realistic article with moderate nesting and tag count — must NOT be rejected.
    const article = '<html><head><title>Docs</title></head><body><header><nav>'
      + '<a href="#">home</a>'.repeat(10) + '</nav></header><main><article><h1>API Guide</h1>'
      + '<section><p>Real content that is long enough to be extractable. </p></section>'.repeat(30)
      + '</article></main></body></html>';
    __setWebFetchTestHooks({ lookup: publicLookup, fetchImpl: async () => html(article) });
    const r = await WebFetchTool.execute({ url: 'https://example.com/docs' } as any, ctx());
    expect(r.isError).toBeUndefined();
    expect(r.text).toContain('API Guide');
  });

  it('DOES call Readability.parse on a normal page that clears the guard (positive control)', async () => {
    // Control: the other tests assert parse was NOT called, so assert it is on the normal path.
    const parseSpy = vi.spyOn(Readability.prototype, 'parse');
    const article = '<html><head><title>Docs</title></head><body><article><h1>API Guide</h1><p>'
      + 'Real content that is long enough to be extractable. '.repeat(30) + '</p></article></body></html>';
    __setWebFetchTestHooks({ lookup: publicLookup, fetchImpl: async () => html(article) });
    const r = await WebFetchTool.execute({ url: 'https://example.com/normal' } as any, ctx());
    expect(r.isError).toBeUndefined();
    expect(parseSpy).toHaveBeenCalled();
    parseSpy.mockRestore();
  });

  it('returns a clean isError (never an uncaught throw) on malformed HTML', async () => {
    // The reviewer saw `new Readability(document)` throw on some malformed input.
    // defineTool's try/catch must convert any such throw into an isError result,
    // not let it escape as an uncaught exception. Passes the depth/tag guard first.
    __setWebFetchTestHooks({ lookup: publicLookup, fetchImpl: async () => html('<html><body><p>< < </ ></</body') });
    const r = await WebFetchTool.execute({ url: 'https://example.com/malformed' } as any, ctx());
    // Either it extracts something OR it errors cleanly — the ONLY failure mode we
    // forbid is a rejected promise / uncaught throw, and awaiting proves neither.
    expect(typeof r.text).toBe('string');
  });

  it('sniffs a no-content-type response and extracts it as HTML', async () => {
    // No content-type but clearly HTML: read it. Encoded to bytes, because a string body makes
    // Response add `content-type: text/plain`.
    const bareBody = new TextEncoder().encode(
      '<!doctype html><html><head><title>Bare</title></head><body><article><h1>Bare Server</h1><p>'
        + 'Real content. '.repeat(40) + '</p></article></body></html>',
    );
    __setWebFetchTestHooks({ lookup: publicLookup, fetchImpl: async () => new Response(bareBody, { status: 200 }) });
    const r = await WebFetchTool.execute({ url: 'https://example.com/bare' } as any, ctx());
    expect(r.isError).toBeUndefined();
    expect(r.text).toContain('Bare Server');
  });

  it('falls back to plain text instead of refusing when the page is too complex', async () => {
    // 200 nested divs — past MAX_DEPTH 150, so Readability must not run. The old
    // code hard-failed here, leaving the model with nothing (Kimi K3 finding #1).
    const deep = '<div>'.repeat(200) + 'THE CONTENT' + '</div>'.repeat(200);
    const r = await fetchWith(`<html><body>${deep}</body></html>`);
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain('THE CONTENT');
    expect(r.text).toContain('simplified extraction');
  });

  it('does not freeze on 200,000 unterminated "<" characters (CRITICAL DoS regression)', async () => {
    // 200,000 unclosed '<' trip the tag guard into the plain-text fallback, where a
    // /<[^>]*>/g regex is quadratic. The scan must be forward-only.
    const adversarial = '<html><body>' + '<'.repeat(200_000);
    const parseSpy = vi.spyOn(Readability.prototype, 'parse');
    const t0 = cpuMs();
    const r = await fetchWith(adversarial, 'https://example.com/adversarial');
    const elapsed = cpuMs() - t0;
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain('simplified extraction');
    expect(parseSpy).not.toHaveBeenCalled(); // guard still stopped Readability, not just stripToText
    expect(elapsed).toBeLessThan(1000); // was 12,194ms before the fix
    parseSpy.mockRestore();
  });

  it('does not freeze when the complexity guard itself scans ~5MB of unterminated "<a" tags (CRITICAL regression, guard tagRe)', async () => {
    // 14,999 '<a' (just under MAX_TAGS) with no '>' reaches the depth check, where a
    // lazy-quantifier regex is quadratic.
    const filler = 'x'.repeat(340); // pads to ~5MB while keeping the '<' count (14,999) under MAX_TAGS
    const adversarial = ('<a ' + filler).repeat(14_999);
    const t0 = cpuMs();
    const r = await fetchWith(adversarial, 'https://example.com/adversarial-guard');
    const elapsed = cpuMs() - t0;
    expect(typeof r.text).toBe('string'); // never an uncaught throw
    expect(elapsed).toBeLessThan(1000); // was 9,965ms before the fix
  });

  it('does not misjudge depth on a comment body whose lowercase fold changes length (CRITICAL regression, round 3)', async () => {
    // 'İ'.toLowerCase() is TWO UTF-16 units: offsets from a lowercased copy overshoot and skip
    // the deep nest. Only one index space may exist.
    const payload = '<!--' + 'İ'.repeat(200_000) + '-->' + '<div>'.repeat(1000) + 'x' + '</div>'.repeat(1000);
    const parseSpy = vi.spyOn(Readability.prototype, 'parse');
    const t0 = cpuMs();
    const r = await fetchWith(`<html><body>${payload}</body></html>`, 'https://example.com/aliasing');
    const elapsed = cpuMs() - t0;
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/too large or deeply nested/);
    expect(r.text).toContain('simplified extraction');
    expect(parseSpy).not.toHaveBeenCalled(); // guard must reject BEFORE Readability, not discover the hang inside it
    expect(elapsed).toBeLessThan(1000); // was 8,376ms before the fix (Readability ran on an actually-1000-deep doc)
    parseSpy.mockRestore();
  });

  // --- script/comment terminator bypass ---
  //
  // htmlparser2 closes <script>/<style> at '</name' plus '>' or whitespace, and '<!-->' /
  // '<!--->' close at once. The guard must agree with the real tokenizer.

  it('rejects a </script > (whitespace-terminated) close bypass — CRITICAL, BLOCKER B2', async () => {
    // A close with a space before '>' is a real close: the <div>s after it must be counted.
    const parseSpy = vi.spyOn(Readability.prototype, 'parse');
    const payload = '<script>x</script >' + '<div>'.repeat(14_900);
    const t0 = cpuMs();
    const r = await fetchWith(payload, 'https://example.com/script-space-bypass');
    const elapsed = cpuMs() - t0;
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/too large or deeply nested/);
    expect(parseSpy).not.toHaveBeenCalled();
    expect(elapsed).toBeLessThan(1000); // was 12,149ms before the fix
    parseSpy.mockRestore();
  });

  it('rejects a <!--> (abrupt-closing comment) bypass — CRITICAL, BLOCKER B2', async () => {
    // '<!-->' is a complete empty comment: the <div>s after it must be counted.
    const parseSpy = vi.spyOn(Readability.prototype, 'parse');
    const payload = '<!-->' + '<div>'.repeat(14_900);
    const t0 = cpuMs();
    const r = await fetchWith(payload, 'https://example.com/comment-abrupt-bypass');
    const elapsed = cpuMs() - t0;
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/too large or deeply nested/);
    expect(parseSpy).not.toHaveBeenCalled();
    expect(elapsed).toBeLessThan(1000); // was 13,656ms before the fix
    parseSpy.mockRestore();
  });

  it('still rejects deep nesting when the script/comment closer is an EXACT, non-bypass match (regression sanity, 6,000 depth)', async () => {
    // Ordinary, exactly closed wrappers behave the same.
    const parseSpy = vi.spyOn(Readability.prototype, 'parse');
    const scriptVariant = '<script>x</script>' + '<div>'.repeat(6_000);
    const t0 = cpuMs();
    const r1 = await fetchWith(scriptVariant, 'https://example.com/script-matched-6000');
    const e1 = cpuMs() - t0;
    expect(r1.text).toMatch(/too large or deeply nested/);

    const commentVariant = '<!-- a real comment -->' + '<div>'.repeat(6_000);
    const t1 = cpuMs();
    const r2 = await fetchWith(commentVariant, 'https://example.com/comment-matched-6000');
    const e2 = cpuMs() - t1;
    expect(r2.text).toMatch(/too large or deeply nested/);

    expect(parseSpy).not.toHaveBeenCalled();
    expect(e1).toBeLessThan(1000);
    expect(e2).toBeLessThan(1000);
    parseSpy.mockRestore();
  });

  // --- self-closing raw-text tag bypass ---
  //
  // htmlparser2 never enters raw-text mode for <script/>, and linkedom ignores the slash on
  // non-void elements, so it stays open like a normal tag.

  it('rejects the <script/><body> escape-hatch bypass — CRITICAL, round 6', async () => {
    // The empty open <script> is closed by htmlparser2's openImpliesClose on <body>, so every
    // <div> after it is real content, not script text.
    const parseSpy = vi.spyOn(Readability.prototype, 'parse');
    const N = 14_895;
    const payload = '<html><head></head><script/><body>' + '<div>'.repeat(N) + '</body></html>';
    const t0 = cpuMs();
    const r = await fetchWith(payload, 'https://example.com/script-selfclose-body-escape');
    const elapsed = cpuMs() - t0;
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/too large or deeply nested/);
    expect(parseSpy).not.toHaveBeenCalled();
    // 2500 allows for load (1,410ms CPU seen); a regression costs ~5,500ms. The real proof is
    // parseSpy above.
    expect(elapsed).toBeLessThan(2500); // was 5,518ms before the fix
    parseSpy.mockRestore();

    // <style/> has the same escape.
    const parseSpy2 = vi.spyOn(Readability.prototype, 'parse');
    const stylePayload = '<html><head></head><style/><body>' + '<div>'.repeat(N) + '</body></html>';
    const t1 = cpuMs();
    const r2 = await fetchWith(stylePayload, 'https://example.com/style-selfclose-body-escape');
    const elapsed2 = cpuMs() - t1;
    expect(r2.isError).toBeFalsy();
    expect(r2.text).toMatch(/too large or deeply nested/);
    expect(parseSpy2).not.toHaveBeenCalled();
    expect(elapsed2).toBeLessThan(1000);
    parseSpy2.mockRestore();
  });

  it('rejects self-closing non-void tags that stay open per the real HTML parser (no script/style needed) — CRITICAL, round 6', async () => {
    // ANY self-closing non-void tag stays open outside SVG/MathML, so plain <div/> repeated
    // nests deeply.
    const parseSpy = vi.spyOn(Readability.prototype, 'parse');
    const N = 700;
    const payload = '<html><body>' + '<div/>'.repeat(N) + 'x</body></html>';
    const t0 = cpuMs();
    const r = await fetchWith(payload, 'https://example.com/div-selfclose-nonvoid');
    const elapsed = cpuMs() - t0;
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/too large or deeply nested/);
    expect(parseSpy).not.toHaveBeenCalled();
    expect(elapsed).toBeLessThan(1000); // was 2,812ms before the fix
    parseSpy.mockRestore();
  });

  it('does not falsely reject ordinary inline SVG icons for the self-closing-tag fix above (no new false positive)', async () => {
    // Inside <svg>/<math> self-closing IS honoured: an article with many self-closing <path>
    // shapes must still extract normally.
    const parseSpy = vi.spyOn(Readability.prototype, 'parse');
    const article =
      '<html><body><article><h1>Title</h1><p>' + 'Real content. '.repeat(40) + '</p>' +
      '<svg viewBox="0 0 24 24"><path d="M1 2"/><circle cx="1" cy="2" r="3"/><path d="M3 4"/></svg>' +
      '</article></body></html>';
    const r = await fetchWith(article, 'https://example.com/svg-icon-not-rejected');
    expect(r.isError).toBeFalsy();
    expect(r.text).not.toMatch(/too large or deeply nested/);
    expect(r.text).toContain('Title');
    expect(parseSpy).toHaveBeenCalled();
    parseSpy.mockRestore();

    const parseSpy2 = vi.spyOn(Readability.prototype, 'parse');
    const shapes = '<path d="M1 2"/>'.repeat(120);
    const sprite =
      '<html><body><svg style="display:none">' + shapes + '</svg>' +
      '<article><h1>Title</h1><p>' + 'Real content. '.repeat(40) + '</p></article></body></html>';
    const r2 = await fetchWith(sprite, 'https://example.com/svg-sprite-not-rejected');
    expect(r2.isError).toBeFalsy();
    expect(r2.text).not.toMatch(/too large or deeply nested/);
    expect(r2.text).toContain('Title');
    expect(parseSpy2).toHaveBeenCalled();
    parseSpy2.mockRestore();
  });

  // --- depth is read off the REAL parsed DOM ---
  //
  // Estimating nesting by scanning raw HTML cannot match the parser; tagCountTooHigh +
  // domTooDeep parse with the same parseHTML() as the pipeline.

  it('rejects a stray unmatched close tag depth bypass for </span>, </p>, and </br> (CRITICAL, round 7)', async () => {
    // htmlparser2 ignores an unmatched close tag (except </p> and </br>), so a guard that
    // decrements on every close reads depth 1 while the real DOM nests N deep.
    const N = 5002; // 10,004 '<' total (span/p/br child), matches the measured PoC size
    for (const closer of ['</span>', '</p>', '</br>']) {
      const parseSpy = vi.spyOn(Readability.prototype, 'parse');
      const payload = ('<div>' + closer).repeat(N);
      const t0 = cpuMs();
      const r = await fetchWith(payload, `https://example.com/stray-close-${closer.replace(/\W/g, '')}`);
      const elapsed = cpuMs() - t0;
      expect(r.isError).toBeFalsy();
      expect(r.text).toMatch(/too large or deeply nested/);
      expect(parseSpy).not.toHaveBeenCalled();
      expect(elapsed).toBeLessThan(1000); // was up to 108,338ms before this fix
      parseSpy.mockRestore();
    }
  });

  it('rejects deep nesting hidden behind SVG/MathML foreign-content integration points: <foreignObject>, <desc>, <math><mtext> (CRITICAL, round 7)', async () => {
    // At HTML integration points (<foreignObject>, <desc>, <mtext>, …) ordinary self-closing
    // rules return inside svg/math, so <div/> stays open there.
    for (const [label, prefix] of [
      ['foreignObject', '<svg><foreignObject>'],
      ['desc', '<svg><desc>'],
      ['mtext', '<math><mtext>'],
    ] as const) {
      const parseSpy = vi.spyOn(Readability.prototype, 'parse');
      const payload = prefix + '<div/>'.repeat(800);
      const t0 = cpuMs();
      const r = await fetchWith(payload, `https://example.com/foreign-integration-${label}`);
      const elapsed = cpuMs() - t0;
      expect(r.isError).toBeFalsy();
      expect(r.text).toMatch(/too large or deeply nested/);
      expect(parseSpy).not.toHaveBeenCalled();
      expect(elapsed).toBeLessThan(1000); // was 7,748ms (foreignObject case) before this fix
      parseSpy.mockRestore();
    }
  });

  it('recognizes every htmlparser2 tag-name terminator after </script — space, tab, LF, FF, CR — not only an exact ">"', async () => {
    // htmlparser2 ends a raw-text element at '>' or any whitespace (space, LF, tab, FF, CR).
    // Depth 200 is past MAX_DEPTH.
    const parseSpy = vi.spyOn(Readability.prototype, 'parse');
    for (const term of [' ', '\t', '\n', '\f', '\r']) {
      const payload = `<script>x</script${term}>${'<div>'.repeat(200)}`;
      const r = await fetchWith(payload, `https://example.com/term-${term.charCodeAt(0)}`);
      expect(r.text).toMatch(/too large or deeply nested/);
    }
    expect(parseSpy).not.toHaveBeenCalled();
    parseSpy.mockRestore();
  });

  it('rejects deep nesting hidden behind a <!---> (three-dash abrupt comment) too', async () => {
    // htmlparser2 "allows long sequences" of dashes before the closing '>'
    // (Tokenizer.js comment on stateInCommentLike) — <!---> closes exactly
    // like <!-->, just with one extra dash.
    const parseSpy = vi.spyOn(Readability.prototype, 'parse');
    const payload = '<!--->' + '<div>'.repeat(200);
    const r = await fetchWith(payload, 'https://example.com/comment-3dash');
    expect(r.text).toMatch(/too large or deeply nested/);
    expect(parseSpy).not.toHaveBeenCalled();
    parseSpy.mockRestore();
  });

  it('does not let a near-miss "</scripts" inside a script body end the script early (correctness, not just DoS)', async () => {
    // A small page never reaches the fallback: "</scripts" is script text, not a close.
    const article = '<html><head><script>var s = "</scripts are neat";</script></head><body><article><h1>API Guide</h1><p>'
      + 'Real content. '.repeat(40) + '</p></article></body></html>';
    const r = await fetchWith(article, 'https://example.com/near-miss-script-close');
    expect(r.isError).toBeUndefined();
    expect(r.text).toContain('API Guide');
    expect(r.text).not.toContain('are neat'); // script source must not leak into the article
  });

  it('does not treat "/" as a </script terminator (fidelity: htmlparser2 excludes it here, unlike an ordinary tag)', async () => {
    // '</script/>' must NOT close the script (no '/' terminator for raw text).
    const page = '<html><body><script>var a = 1; //</script/> not real markup</script><article><h1>Real</h1><p>'
      + 'Real content. '.repeat(40) + '</p></article></body></html>';
    const r = await fetchWith(page, 'https://example.com/slash-not-terminator');
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain('Real');
    expect(r.text).not.toContain('not real markup'); // stayed inside the script on both sides of the '/>' — never counted or leaked
  });

  it('does not freeze on 5MB of bare "<" characters (guard tag-count pre-check)', async () => {
    // The tag-count pre-check stays instant at the full 5MB cap.
    const adversarial = '<'.repeat(5 * 1024 * 1024);
    const t0 = cpuMs();
    const r = await fetchWith(adversarial, 'https://example.com/bare-lt');
    const elapsed = cpuMs() - t0;
    expect(typeof r.text).toBe('string');
    expect(elapsed).toBeLessThan(1000);
  });

  it('discloses the fallback char cap when the too-complex page exceeds it (fix: WebFetch declares its body caps)', async () => {
    // Past FALLBACK_CHAR_CAP (200,000) the fallback must say it scanned a prefix, with the real
    // HTML length as `bounds.total`.
    const adversarial = '<html><body>' + '<'.repeat(200_000);
    const r = await fetchWith(adversarial, 'https://example.com/adversarial-cap');
    expect(r.isError).toBeFalsy();
    expect(r.bounds).toEqual({
      shown: 200_000,
      total: adversarial.length,
      unit: 'chars',
      moreHint: 'fetch a more specific URL, or a narrower section of the page',
    });
    expect(r.text).toMatch(new RegExp(`showing 200000 of ${adversarial.length} chars`));
    expect(r.text).not.toContain('first 200KB'); // the retired hand-rolled wording
    expect(r.text).not.toContain('[output truncated: showing'); // the bare no-advice fallback
  });

  it('reports the 5MB network cap as separate prose when it fires alongside the 200KB fallback cap (fix: WebFetch declares its body caps)', async () => {
    // The fallback must disclose the 5MB network cut too. Only one `bounds` rides a result (the
    // tighter 200KB cap), so the 5MB fact stays in `text`.
    const oversized = '<html><body>' + '<div>x</div>'.repeat(500_000); // ~6MB
    __setWebFetchTestHooks({
      lookup: publicLookup,
      fetchImpl: async () => html(oversized),
    });
    const r = await WebFetchTool.execute({ url: 'https://example.com/huge' } as any, ctx());
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain('simplified extraction');
    // sanity: readBodyCapped really did cut it down from the ~6MB source
    expect(r.text.length).toBeLessThan(oversized.length);
    expect(r.bounds).toMatchObject({ shown: 200_000, total: 5 * 1024 * 1024, unit: 'chars' });
    expect(r.text).toContain('cut off at the 5MB fetch cap'); // the 5MB fact, still disclosed
    expect(r.text).not.toContain('[body truncated at 5MB]'); // the retired hand-rolled wording
    expect(r.text).not.toContain('[output truncated: showing'); // the bare no-advice fallback
  });

  it('declares the 5MB body cap via bounds with an unknown total (fix: WebFetch declares its body caps)', async () => {
    // total is null: the server never said how much was past MAX_BODY_BYTES. Assert the WHOLE
    // notice line: defineTool's 30,000-char cap merges both bounds onto it, where mixed units
    // ('chars' and 'bytes') would show.
    const oversized = 'a'.repeat(6 * 1024 * 1024); // > MAX_BODY_BYTES (5MB)
    __setWebFetchTestHooks({
      lookup: publicLookup,
      fetchImpl: async () => new Response(oversized, { status: 200, headers: { 'content-type': 'text/plain' } }),
    });
    const r = await WebFetchTool.execute({ url: 'https://example.com/huge.txt' } as any, ctx());
    expect(r.isError).toBeFalsy();
    const moreHint = 'fetch a more specific URL, or a narrower section of the page';
    expect(r.bounds).toEqual({ shown: 5 * 1024 * 1024, total: null, unit: 'chars', moreHint });
    const rawText = `Source: https://example.com/huge.txt\n\n${'a'.repeat(5 * 1024 * 1024)}`;
    const t = truncateOutput(rawText, { maxChars: 30_000 });
    const notice = composeNotice(r.bounds, t.truncated ? { shown: t.text.length, total: t.totalChars } : null, undefined);
    // The untrusted-content frame wraps the CAPPED text; the notice stays outside it.
    expect(r.text).toBe(`<untrusted-content source="WebFetch">\n${t.text}\n</untrusted-content>` + notice);
    // total: null renders as "more may exist", never "N of at least N" or an invented count.
    expect(r.text).toMatch(/5242880 chars \(more may exist — exact total unknown\)/);
    expect(r.text).not.toMatch(/5242880 bytes/); // the retired, unit-mismatched wording
    expect(r.text).not.toMatch(/at least 5242880/); // the retired tautological wording
    expect(r.text).toContain('fetch a more specific URL'); // real, tool-specific widening advice
    expect(r.text).not.toContain('[body truncated at 5MB]'); // the retired hand-rolled wording
    expect(r.text).not.toContain('[output truncated: showing'); // the bare no-advice fallback
  });

  it('does not claim two different units for the same text on a large non-HTML body (BLOCKER, round 7, CJK unit-mismatch regression)', async () => {
    // ASCII cannot tell bytes from chars apart; 3-byte characters can: `shown` must be the
    // decoded length, in 'chars'.
    const CJK = '你'; // 3 bytes in UTF-8 ('你')
    const oversized = CJK.repeat(2_000_000); // exactly 6,000,000 bytes
    expect(Buffer.byteLength(oversized, 'utf8')).toBe(6_000_000); // sanity: the premise this test rests on
    __setWebFetchTestHooks({
      lookup: publicLookup,
      fetchImpl: async () => new Response(oversized, { status: 200, headers: { 'content-type': 'text/plain' } }),
    });
    const r = await WebFetchTool.execute({ url: 'https://example.com/huge-cjk.txt' } as any, ctx());
    expect(r.isError).toBeFalsy();
    // Decoded independently of web-fetch.ts.
    const decodedRaw = Buffer.from(oversized, 'utf8').subarray(0, 5 * 1024 * 1024).toString('utf8');
    expect(decodedRaw.length).toBe(1_747_627); // pins the premise's own numbers
    expect(r.bounds).toEqual({
      shown: decodedRaw.length,
      total: null,
      unit: 'chars',
      moreHint: 'fetch a more specific URL, or a narrower section of the page',
    });
    // The whole-line, unit-consistency assertion: exactly one unit ("chars")
    // appears in the notice, never two units describing the same `text`.
    const noticeLine = r.text.slice(r.text.lastIndexOf('\n['));
    const unitMentions = noticeLine.match(/\d[\d,]* (chars|bytes)/g) ?? [];
    expect(unitMentions.length).toBeGreaterThan(0);
    expect(unitMentions.every((m) => m.endsWith('chars'))).toBe(true); // never "bytes" alongside "chars"
    expect(r.text).not.toMatch(/5242880 bytes/); // the retired, overstated, wrong-unit claim
  });

  it('does not overstate what was shown when a >5MB HTML body extracts to a short article (fix: BLOCKER B1)', async () => {
    // A 6MB page with a short article: `bounds` must not claim 5MB was shown. The padding sits
    // in an HTML comment, inert to the guard and to Readability.
    const filler = 'x'.repeat(6_000_000);
    const page = `<html><head><title>Padded</title></head><body><article><h1>Article</h1><p>Short real article.</p></article><!--${filler}--></body></html>`;
    __setWebFetchTestHooks({
      lookup: publicLookup,
      fetchImpl: async () => new Response(page, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }),
    });
    const r = await WebFetchTool.execute({ url: 'https://example.com/padded-article' } as any, ctx());
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain('Short real article.');
    expect(r.bounds).toBeTruthy();
    // sanity: the network fetch really did truncate at 5MB
    expect(r.bounds!.total).toBeNull();
    expect(r.bounds!.unit).toBe('chars');
    // The core B1 assertion: `shown` must describe the ACTUAL text returned
    // (a short article's worth of markdown), never the 5MB network cap.
    expect(r.bounds!.shown).toBeLessThan(10_000);
    // The rendered notice must not be able to read as "we showed you (at
    // least) everything".
    expect(r.text).not.toMatch(/5242880 of (at least )?5242880/);
    expect(r.text).not.toMatch(/showing 5242880/);
    // The 5MB network fact is real information and must still be disclosed,
    // same pattern as the too-complex-extraction branch's own note.
    expect(r.text).toContain('cut off at the 5MB fetch cap');
  });

  // --- 'İ' aliasing in stripToText: lowercasing it grows by one UTF-16 unit, so offsets from a
  // lowercased copy drift.

  it('does not leak script source or drop visible text on an İ-prefixed too-complex fallback (CRITICAL-adjacent honesty regression)', () => {
    // stripToText directly. 79 'x's land the drifted offset on a later '<p>', which would be
    // read as an unclosed <script> and drop the rest.
    const withIota = 'İ'.repeat(100) + '<script>JUNK</script>' + 'x'.repeat(79) + '<p>DROPME_TEXT_HERE!</p>TAIL_OK';
    const t = stripToText(withIota);
    expect(t).toContain('DROPME_TEXT_HERE');
    expect(t).not.toContain('JUNK');
    // Control: same shape and length, 'q' instead of 'İ' (no UTF-16 expansion
    // on lowercasing) — must already be correct, proving the defect is
    // specific to the aliasing, not the script-stripping logic in general.
    const withQ = 'q'.repeat(100) + '<script>JUNK</script>' + 'x'.repeat(79) + '<p>DROPME_TEXT_HERE!</p>TAIL_OK';
    const control = stripToText(withQ);
    expect(control).toContain('DROPME_TEXT_HERE');
    expect(control).not.toContain('JUNK');
  });

  it('does not leak script source or drop visible text on an İ-prefixed too-complex fallback, end-to-end through execute()', async () => {
    // Same payload, routed through the real too-complex branch (via enough
    // trailing nested <div>s to clear MAX_DEPTH) so this pins the guard-path
    // fallback's actual output, not just the underlying stripToText unit.
    const body = '<html><body>'
      + 'İ'.repeat(100) + '<script>JUNK</script>' + 'x'.repeat(79) + '<p>DROPME_TEXT_HERE!</p>TAIL_OK'
      + '<div>'.repeat(200) + 'y' + '</div>'.repeat(200)
      + '</body></html>';
    const r = await fetchWith(body, 'https://example.com/iota-fallback');
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain('simplified extraction'); // confirms this went through the guard path
    expect(r.text).toContain('DROPME_TEXT_HERE');
    expect(r.text).not.toContain('JUNK');
  });

  it('does not let a leading İ turn off the JS-rendered disclosure on a real Next.js-shaped page', () => {
    // looksJsRendered must strip scripts despite 'İ' drift, or an ordinary Turkish page clears
    // the density floor and the disclosure is silently turned off.
    const html = fixture('vitest-config.html');
    expect(looksJsRendered(html)).toBe(true); // baseline, no İ
    expect(looksJsRendered('İ'.repeat(60) + html)).toBe(true); // must stay true
  });

  it('falls back to whole-body markdown when Readability finds no article', async () => {
    // A dashboard/index page with no readable article — Readability returns null,
    // and we must still return SOMETHING structured, never a silent empty result.
    __setWebFetchTestHooks({ lookup: publicLookup, fetchImpl: async () => html(
      '<html><head><title>Dashboard</title></head><body><div><a href="/one">One</a><a href="/two">Two</a></div></body></html>',
    ) });
    const r = await WebFetchTool.execute({ url: 'https://example.com/dash' } as any, ctx());
    expect(r.isError).toBeUndefined();
    expect(r.text).toContain('One');
    expect(r.text).toContain('Two');
  });

  // --- empty-extraction honesty ---
  // A short page, a JS shell and a failed extraction must read differently, and none may
  // assert a cause that was not established.

  it('says plainly when a page is genuinely short (little content anywhere, not a fetch problem)', async () => {
    // Little text in the whole raw page: "just short", not a failure or a JS guess.
    const r = await fetchWith('<html><body><h1>Hi</h1></body></html>', 'https://example.com/tiny-page');
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/short|mostly-empty/i);
    expect(r.text).not.toMatch(/JavaScript-rendered/i);
    expect(r.text).not.toMatch(/isn't clear why|is not clear why/i);
  });

  it('names the JS-rendered cause and gives a concrete next step when extraction is empty AND the JS-render heuristic fires', async () => {
    // A JS shell with nothing extractable needs an actual next action.
    const filler = '<div class="pad-0123456789012345678901234567890123456789"></div>'.repeat(250);
    const page = '<html><head><title>App Shell</title></head><body>' + filler
      + '<div id="__next"></div>'
      + '<script id="__NEXT_DATA__" type="application/json">' + JSON.stringify({ x: 'y'.repeat(500) }) + '</script>'
      + '</body></html>';
    const r = await fetchWith(page, 'https://example.com/js-shell-empty');
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/JavaScript-rendered/i);
    expect(r.text).toMatch(/WebSearch/); // concrete next step, house style
    expect(r.text).not.toMatch(/short|mostly-empty/i);
    expect(r.text).not.toMatch(/isn't clear why|is not clear why/i);
  });

  it('admits the cause is unclear when extraction is empty, the page had real text elsewhere, and the JS-render heuristic did NOT fire', async () => {
    // Long <title>, empty <body>, no JS marker: say extraction came back empty, never "requires
    // JavaScript".
    const longTitle = 'word '.repeat(150); // 750 raw chars, well past the substantial-text floor
    const page = `<html><head><title>${longTitle}</title></head><body></body></html>`;
    const r = await fetchWith(page, 'https://example.com/unexplained-empty');
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/isn't clear why|is not clear why/i);
    expect(r.text).not.toMatch(/JavaScript-rendered/i);
    expect(r.text).not.toMatch(/genuinely short|mostly-empty/i);
    expect(r.text).toMatch(/WebSearch/); // still gets a concrete next step, house style
  });

  it('does not disturb the existing JS-render disclosure when extraction is NOT thin (regression floor)', async () => {
    // A JS-rendered page with real extracted text keeps the "a section may be missing" wording.
    const r = await fetchWith(fixture('vitest-config.html'), 'https://example.com/vitest-config-full');
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/JavaScript-rendered/i);
    expect(r.text).toContain('If a section you expected is absent, it is likely rendered client-side.');
  });
});

describe('looksJsRendered', () => {
  it('flags the VitePress page whose content never reaches an HTTP client', () => {
    // Detected by the __VP_HASH_MAP__ marker alone: this fixture's <div id="app"> is not empty.
    expect(looksJsRendered(fixture('vitest-config.html'))).toBe(true);
  });

  it('does NOT flag a server-rendered docs page of similar shape', () => {
    // Same tool, same extraction ratio (69% vs 70%) — the discriminator has to be
    // text density plus framework markers, not coverage.
    expect(looksJsRendered(fixture('asyncio.html'))).toBe(false);
  });

  it('does not flag a small plain page', () => {
    expect(looksJsRendered('<html><body><h1>Hi</h1><p>Some words here.</p></body></html>')).toBe(false);
  });

  it('does not flag an SSR page whose density only looks low because of a hydration blob', () => {
    // A large hydration blob must not count in the density denominator and flag a complete
    // server-rendered page.
    const prose = '<article><h1>Guide</h1>'
      + '<p>Real server-rendered paragraph content that is complete and present. </p>'.repeat(60)
      + '</article>';
    const blob = 'x'.repeat(52_000);
    const ssrPage = `<html><body><div id="__next">${prose}</div>`
      + `<script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":"${blob}"}}</script>`
      + '</body></html>';
    expect(looksJsRendered(ssrPage)).toBe(false);
  });
});

describe('resolveFragment', () => {
  const html = fixture('vitest-config.html');

  it('reports a fragment the served HTML never contained', () => {
    // id="include" appears nowhere in the page.
    expect(resolveFragment(html, '## Config Options\n\ntext', 'include').kind).toBe('absent');
  });

  it('reports a fragment present in the HTML but missing from the extraction', () => {
    expect(resolveFragment(html, '# Nothing relevant here', 'config-options').kind).toBe('dropped');
  });

  it('returns the section when the fragment survived extraction', () => {
    // VitePress headings carry a trailing anchor link, so match on the href, not a slug.
    const md = '## Intro\n\nfirst\n\n## Config Options [​](#config-options)\n\nthe body\n\n## After\n\nlast';
    const r = resolveFragment(html, md, 'config-options');
    expect(r.kind).toBe('found');
    if (r.kind === 'found') {
      expect(r.section).toContain('the body');
      expect(r.section).not.toContain('last');
      expect(r.exactCase).toBe(true);
    }
  });

  // --- every anchor form: single-quoted, unquoted, <a name> ---

  it('finds a single-quoted id', () => {
    const page = "<html><body><h2 id='alpha'>Alpha</h2></body></html>";
    expect(resolveFragment(page, '## Alpha', 'alpha').kind).not.toBe('absent');
  });

  it('finds an unquoted id', () => {
    const page = '<html><body><h2 id=beta>Beta</h2></body></html>';
    expect(resolveFragment(page, '## Beta', 'beta').kind).not.toBe('absent');
  });

  it('finds a legacy <a name="..."> anchor', () => {
    const page = '<html><body><a name="gamma"></a><h2>Gamma</h2></body></html>';
    expect(resolveFragment(page, '## Gamma', 'gamma').kind).not.toBe('absent');
  });

  // --- HTML ids are case-sensitive ---

  it('matches an id exactly by case, and does not treat different-case ids as a match by default', () => {
    const page = '<html><body><h2 id="Foo">Foo</h2><h2 id="foo">also foo</h2></body></html>';
    const r = resolveFragment(page, '## Foo', 'Foo');
    expect(r.kind).toBe('found');
    if (r.kind === 'found') expect(r.exactCase).toBe(true);
  });

  it('falls back to a case-insensitive match and reports it as such', () => {
    const page = '<html><body><h2 id="Foo">Foo</h2></body></html>';
    const r = resolveFragment(page, '## Foo', 'foo'); // requested lowercase, served id is "Foo"
    expect(r.kind).toBe('found');
    if (r.kind === 'found') expect(r.exactCase).toBe(false);
  });

  // --- linkedom does not lowercase attribute NAMES, so <h2 ID="x"> and <a NAME="x"> are
  // invisible to [id] / a[name] queries ---

  it('resolves an id whose ATTRIBUTE NAME is uppercase (<h2 ID="upattr">)', () => {
    const page = '<html><body><h2 ID="upattr">Section Title</h2></body></html>';
    expect(resolveFragment(page, '## Section Title', 'upattr').kind).not.toBe('absent');
  });

  it('resolves a legacy anchor whose ATTRIBUTE NAME is uppercase (<a NAME="legacyU">)', () => {
    const page = '<html><body><a NAME="legacyU"></a><h2>Legacy</h2></body></html>';
    expect(resolveFragment(page, '## Legacy', 'legacyU').kind).not.toBe('absent');
  });

  // --- when the body was truncated, `absent` must not claim the anchor does not exist ---

  it('reports bodyTruncated: false when the full document was examined', () => {
    const r = resolveFragment('<html><body>no anchors here</body></html>', '', 'missing');
    expect(r).toEqual({ kind: 'absent', bodyTruncated: false });
  });

  it('reports bodyTruncated: true when the caller says the body was cut off', () => {
    const r = resolveFragment('<html><body>no anchors here</body></html>', '', 'missing', true);
    expect(r).toEqual({ kind: 'absent', bodyTruncated: true });
  });

  it('resolves quickly against thousands of <a> tags with no name= (regression floor, was ANCHOR_NAME_RE)', () => {
    // A floor: fragment resolution over thousands of real <a> elements stays under a second.
    const unit = '<a href="#">' + 'x'.repeat(660) + '</a>';
    const body = '<html><body>' + unit.repeat(7000) + '</body></html>';
    const t0 = cpuMs();
    const r = resolveFragment(body, '# nothing relevant', 'section');
    const elapsed = cpuMs() - t0;
    expect(r.kind).toBe('absent');
    expect(elapsed).toBeLessThan(1000); // was ~9,810ms with the old regex before the original fix
  });

  // --- fragment resolution queries the same linkedom document, not raw HTML ---

  it('finds an id on a <script> element\'s own opening tag (IMPORTANT — script/style attrs were discarded)', () => {
    // id="check-dark-mode" sits on a <script id> element.
    const r = resolveFragment(html, '# irrelevant heading', 'check-dark-mode');
    expect(r.kind).not.toBe('absent');
  });

  it('the WebFetchTool pipeline no longer falsely denies an id that lives on a <script> tag', async () => {
    // End to end: that id is "dropped", not "absent". Uses fetchWith: this block's `html` is the
    // fixture string.
    const r = await fetchWith(html, 'https://example.com/config#check-dark-mode');
    expect(r.isError).toBeFalsy();
    expect(r.text).not.toMatch(/contains no anchor named/);
  });

  it('finds an id past a `>` inside a different attribute\'s quoted value (IMPORTANT — old scan truncated the tag)', () => {
    // A '>' inside a quoted attribute must not end the tag.
    const page = '<html><body><a title="a>b" id="realid"></a><div onclick="if(a>b)f()" id="clickid"></div></body></html>';
    expect(resolveFragment(page, '# irrelevant', 'realid').kind).not.toBe('absent');
    expect(resolveFragment(page, '# irrelevant', 'clickid').kind).not.toBe('absent');
  });

  it('does NOT fabricate an anchor from an id inside a <textarea> (MINOR — raw-text elements)', () => {
    // <textarea>, <title> and <xmp> content is raw text, so tag-shaped text in it is no anchor.
    const page = '<html><body><textarea><a id="tafake"></textarea></body></html>';
    expect(resolveFragment(page, '# irrelevant', 'tafake').kind).toBe('absent');
  });

  it('re-measures the id count with the collector itself, not grep (round-2 process note)', () => {
    // Every id in the parsed DOM must actually resolve, not just match in count.
    const { document } = parseHTML(html);
    const ids = new Set<string>();
    for (const el of document.querySelectorAll('[id]')) {
      const id = el.getAttribute('id');
      if (id) ids.add(id);
    }
    expect(ids.size).toBe(12); // grep -o 'id="[^"]*"' tests/fixtures/web/vitest-config.html | sort -u | wc -l
    for (const id of ids) {
      expect(resolveFragment(html, '# irrelevant heading', id).kind).not.toBe('absent');
    }
  });

  // --- data-id= and the like are not anchors: each must report `absent`, never `dropped` ---

  it('does not treat data-id= as a real anchor id', () => {
    const page = '<html><body><div data-id="ghost">text</div></body></html>';
    expect(resolveFragment(page, '# Nothing relevant', 'ghost').kind).toBe('absent');
  });

  it('does not treat an id= inside a different attribute\'s value (href query string) as a real anchor id', () => {
    const page = '<html><body><a href="/page?id=42">link</a></body></html>';
    expect(resolveFragment(page, '# Nothing relevant', '42').kind).toBe('absent');
  });

  it('does not treat id= assigned inside a <script> body as a real anchor id', () => {
    const page = '<html><body><script>el.id = "jsassigned"; var s = "id=leaked";</script></body></html>';
    expect(resolveFragment(page, '# Nothing relevant', 'jsassigned').kind).toBe('absent');
  });

  it('does not treat id= written inside an HTML comment as a real anchor id', () => {
    const page = '<html><body><!-- id="commented" --><p>text</p></body></html>';
    expect(resolveFragment(page, '# Nothing relevant', 'commented').kind).toBe('absent');
  });
});
