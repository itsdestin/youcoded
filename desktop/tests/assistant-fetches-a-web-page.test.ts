// The assistant's WebFetch tool end to end: a stubbed network (public DNS + a canned page) behind the REAL tool.
import * as fs from 'fs';
import * as path from 'path';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { Readability } from '@mozilla/readability';
import { parseHTML } from 'linkedom';
import { WebFetchTool, __setWebFetchTestHooks, looksJsRendered, resolveFragment, stripToText } from '../src/main/harness/tools/web-fetch';
import { truncateOutput, composeNotice } from '../src/main/harness/tools/truncate';

// Budgets measure CPU time, never wall clock: a quadratic path is pure CPU burn, while wall time includes time descheduled behind other workers.
const cpuMs = (): number => { const { user, system } = process.cpuUsage(); return (user + system) / 1000; };
const ctx = () => ({ sessionId: 's', cwd: 'C:\\proj', signal: new AbortController().signal, readRegistry: new Map(), todos: [] as any[] });
const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
const html = (body: string) => new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
// Real pages: vitest-config.html is the false negative (its docs arrive via client-side JS); asyncio.html is server-rendered at a near-identical ratio.
const fixture = (n: string) => fs.readFileSync(path.join(__dirname, 'fixtures', 'web', n), 'utf8');
const MORE_HINT = /more specific URL/;
const article = (title = 'Title') => `<article><h1>${title}</h1><p>${'Real content. '.repeat(40)}</p></article>`;

const run = (url: string) => WebFetchTool.execute({ url } as any, ctx());
/** Serve a page (or a prepared Response, served once) for any URL, then fetch it. */
const fetchWith = (body: string | Response, url = 'https://example.com/deep') => {
  __setWebFetchTestHooks({ lookup: publicLookup, fetchImpl: async () => (typeof body === 'string' ? html(body) : body) });
  return run(url);
};
const plain = (body: string | Uint8Array<ArrayBuffer>, type = 'text/plain') => new Response(body, { status: 200, headers: { 'content-type': type } });

afterEach(() => __setWebFetchTestHooks({}));

describe('what the assistant may fetch', () => {
  const redirect = (to: string) => new Response(null, { status: 302, headers: { location: to } });

  it('refuses private and internal addresses, and experiment runs, before any request is made', async () => {
    const fetchImpl = vi.fn(async () => html('x'));
    __setWebFetchTestHooks({ lookup: async () => [{ address: '10.0.0.5', family: 4 }], fetchImpl });
    const priv = await run('https://internal.corp/secrets');
    expect(priv.isError).toBe(true);
    expect(priv.text).toMatch(/private|internal/i);
    expect(fetchImpl).not.toHaveBeenCalled();

    // The experiment switch must refuse BEFORE DNS or HTTP, and not alter the tool's metadata.
    const lookup = vi.fn(publicLookup);
    __setWebFetchTestHooks({ lookup, fetchImpl });
    const metadata = { name: WebFetchTool.name, description: WebFetchTool.description };
    vi.stubEnv('YOUCODED_LUNA_EXPERIMENT', '1');
    try {
      const r = await run('https://example.invalid/');
      expect(r.isError).toBe(true);
      expect(r.text).toMatch(/experiment.*network/i);
      expect(lookup).not.toHaveBeenCalled();
      expect(fetchImpl).not.toHaveBeenCalled();
      expect({ name: WebFetchTool.name, description: WebFetchTool.description }).toEqual(metadata);
    } finally { vi.unstubAllEnvs(); }
  });

  it('asks about the website, not the page; a redirect to another site is refused and names it, within the same site it works', async () => {
    expect(WebFetchTool.permissionSubject({ url: 'https://a.b/c' } as any)).toBe('a.b');
    const fetchImpl = vi.fn(async (u: string) => (u.includes('a.example') ? redirect('https://b.example/x') : html('hi')));
    __setWebFetchTestHooks({ lookup: publicLookup, fetchImpl: fetchImpl as any });
    const r = await run('https://a.example/');
    expect(r.isError).toBe(true);
    expect(r.text).toContain('b.example'); // so it gets its own question
    expect(fetchImpl).toHaveBeenCalledTimes(1); // the other site is never contacted

    __setWebFetchTestHooks({ lookup: publicLookup, fetchImpl: (async (u: string) => (u === 'https://a.example/' ? redirect('https://www.a.example/y') : html('<html><body><p>done</p></body></html>'))) as any });
    expect((await run('https://a.example/')).isError).toBeFalsy(); // www folded
  });

  it('settles a user Stop during a pending DNS lookup without sending the request', async () => {
    const controller = new AbortController();
    let entered!: () => void; let release!: (v: Awaited<ReturnType<typeof publicLookup>>) => void;
    const started = new Promise<void>((r) => { entered = r; });
    const dns = new Promise<Awaited<ReturnType<typeof publicLookup>>>((r) => { release = r; });
    const fetchImpl = vi.fn(async () => html('not reached'));
    __setWebFetchTestHooks({ lookup: () => { entered(); return dns; }, fetchImpl });
    const work = WebFetchTool.execute({ url: 'https://pending.example/' } as any, { ...ctx(), signal: controller.signal });
    try {
      await started;
      controller.abort();
      // WHY: the tool must answer while DNS is still pending, so race it against "nothing yet".
      await new Promise<void>((r) => setImmediate(r));
      const result = await Promise.race([work, Promise.resolve(null)]);
      expect(result).toMatchObject({ isError: true });
      expect(result?.text).toMatch(/canceled/i);
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally { release(await publicLookup()); await work; }
  });
});

describe('what comes back for an ordinary page', () => {
  it('extracts an article without the page chrome, and falls back to the whole body when there is no article', async () => {
    const r = await fetchWith(`<html><head><title>Docs</title></head><body><nav>junk nav</nav>${article('API Guide')}</body></html>`, 'https://example.com/docs');
    expect(r.isError).toBeUndefined();
    expect(r.text).toContain('API Guide');
    expect(r.text).not.toContain('junk nav');
    expect(r.text).toContain('Source: https://example.com/docs');
    const dash = await fetchWith('<html><head><title>Dashboard</title></head><body><div><a href="/one">One</a><a href="/two">Two</a></div></body></html>');
    expect(dash.isError).toBeUndefined();
    expect(dash.text).toMatch(/One[\s\S]*Two/);
  });

  it('passes text and JSON through, sniffs HTML with no content type, and says plainly why it cannot read a PDF or an error page', async () => {
    expect((await fetchWith(plain('{"ok":true}', 'application/json'), 'https://example.com/api')).text).toContain('"ok":true');
    // Bytes, not a string: a string body makes Response add a text/plain type and defeats the case.
    const bare = await fetchWith(new Response(new TextEncoder().encode(`<!doctype html><html><body>${article('Bare Server')}</body></html>`), { status: 200 }));
    expect(bare.isError).toBeUndefined();
    expect(bare.text).toContain('Bare Server');
    const pdf = await fetchWith(plain(new Uint8Array([0x25, 0x50, 0x44, 0x46]), 'application/pdf'));
    expect(pdf.isError).toBe(true);
    expect(pdf.text).toMatch(/application\/pdf/);
    const missing = await fetchWith(new Response('nope', { status: 404 }));
    expect(missing.isError).toBe(true);
    expect(missing.text).toContain('404');
  });

  it('survives malformed HTML without an uncaught throw', async () => {
    expect(typeof (await fetchWith('<html><body><p>< < </ ></</body')).text).toBe('string');
  });

  it('keeps script source out of the article: "</scripts" and "</script/>" do not end a script', async () => {
    // The real parser (not a hand scan) decides what is script text.
    for (const [page, visible, leaked] of [
      [`<html><head><script>var s = "</scripts are neat";</script></head><body>${article('API Guide')}</body></html>`, 'API Guide', 'are neat'],
      [`<html><body><script>var a = 1; //</script/> not real markup</script>${article('Real')}</body></html>`, 'Real', 'not real markup'],
    ]) {
      const r = await fetchWith(page);
      expect(r.isError).toBeFalsy();
      expect(r.text).toContain(visible);
      expect(r.text).not.toContain(leaked);
    }
  });
});

describe('a hostile page degrades to plain text instead of burning CPU', () => {
  const div = (n: number) => '<div>'.repeat(n);
  const close = (n: number) => '</div>'.repeat(n);
  const BODY_DIVS = 14_895;
  const timed = async (payload: string) => { const t0 = cpuMs(); const r = await fetchWith(payload, 'https://example.com/hostile'); return { r, elapsed: cpuMs() - t0 }; };

  /** Readability must never run on these: the guard fires before parse, so the spy is the real proof. */
  const expectDegraded = async (payload: string, budgetMs = 1000) => {
    const parseSpy = vi.spyOn(Readability.prototype, 'parse');
    try {
      const { r, elapsed } = await timed(payload);
      expect(r.isError).toBeFalsy();
      expect(r.text).toMatch(/too large or deeply nested/);
      expect(r.text).toContain('simplified extraction');
      expect(parseSpy).not.toHaveBeenCalled();
      expect(elapsed).toBeLessThan(budgetMs);
      return r;
    } finally { parseSpy.mockRestore(); }
  };
  // The guard reads depth off the REAL parser tree, so every shape the parser treats as nesting must be counted. Most are bypasses of an older hand scan.
  const HOSTILE: Array<[name: string, payload: string, budgetMs: number]> = [
    ['5000-deep nesting', `<html><body>${div(5000)}x${close(5000)}</body></html>`, 1000],
    ['a high tag count (breadth, not depth)', `<html><body><table>${'<tr><td>x</td></tr>'.repeat(20000)}</table></body></html>`, 1000],
    ['200,000 unterminated "<"', '<html><body>' + '<'.repeat(200_000), 1000],
    // WHY: 'İ'.toLowerCase() is two UTF-16 units, so a lowercased copy skipped past the nest that follows the comment.
    ['a comment whose lowercase fold changes length', `<html><body><!--${'İ'.repeat(200_000)}-->${div(1000)}x${close(1000)}</body></html>`, 1000],
    ['</script > hiding 14,900 divs', '<script>x</script >' + div(14_900), 1000],
    ['<!--> abrupt comment hiding 14,900 divs', '<!-->' + div(14_900), 1000],
    ['<!---> three-dash abrupt comment', '<!--->' + div(200), 1000],
    ['an exactly closed script then 6,000 divs', '<script>x</script>' + div(6000), 1000],
    ['an exactly closed comment then 6,000 divs', '<!-- a real comment -->' + div(6000), 1000],
    // <script/> stays OPEN on the real stack until <body>, so the divs are real top-level content. 2500: a run at load ~38 measured 1,410ms.
    ['<script/><body> escape hatch', `<html><head></head><script/><body>${div(BODY_DIVS)}</body></html>`, 2500],
    ['<style/><body> escape hatch', `<html><head></head><style/><body>${div(BODY_DIVS)}</body></html>`, 1000],
    ['700 self-closing <div/> elements', `<html><body>${'<div/>'.repeat(700)}x</body></html>`, 1000],
    ...['</span>', '</p>', '</br>'].map((closer) => [`${closer} after every <div> never closes anything`, ('<div>' + closer).repeat(5002), 1000] as [string, string, number]),
    // Integration points flip back to ordinary self-closing rules inside svg/math.
    ...[['foreignObject', '<svg><foreignObject>'], ['desc', '<svg><desc>'], ['mtext', '<math><mtext>']].map(([label, prefix]) =>
      [`<div/> x800 inside ${label}`, prefix + '<div/>'.repeat(800), 1000] as [string, string, number]),
    // Every tag-name terminator after </script closes it: space, tab, LF, FF, CR.
    ...[' ', '\t', '\n', '\f', '\r'].map((t) => [`</script${JSON.stringify(t)}> closes the script`, `<script>x</script${t}>${div(200)}`, 1000] as [string, string, number]),
  ];
  it.each(HOSTILE)('degrades %s', async (_name, payload, budget) => { await expectDegraded(payload, budget); });

  it('keeps the page text when it falls back, rather than refusing', async () => {
    expect((await expectDegraded(`<html><body>${div(200)}THE CONTENT${close(200)}</body></html>`)).text).toContain('THE CONTENT');
  });

  it.each([
    ['~5MB of unterminated "<a" tags just under the tag cap', ('<a ' + 'x'.repeat(340)).repeat(14_999)],
    ['5MB of bare "<"', '<'.repeat(5 * 1024 * 1024)],
  ])('the guard\'s own scans stay linear on %s', async (_name, adversarial) => {
    const { r, elapsed } = await timed(adversarial);
    expect(typeof r.text).toBe('string');
    expect(elapsed).toBeLessThan(1000);
  });

  it('does not reject ordinary pages: a normal article, an inline icon and a 120-shape sprite all reach Readability', async () => {
    const extractsNormally = async (page: string, mustContain: string) => {
      const parseSpy = vi.spyOn(Readability.prototype, 'parse');
      try {
        const r = await fetchWith(page);
        expect(r.isError).toBeFalsy();
        expect(r.text).not.toMatch(/too large or deeply nested/);
        expect(r.text).toContain(mustContain);
        expect(parseSpy).toHaveBeenCalled(); // positive control: a guard that stopped invoking Readability would fail here
      } finally { parseSpy.mockRestore(); }
    };
    await extractsNormally('<html><head><title>Docs</title></head><body><header><nav>' + '<a href="#">home</a>'.repeat(10) + '</nav></header><main><article><h1>API Guide</h1>'
      + '<section><p>Real content that is long enough to be extractable. </p></section>'.repeat(30) + '</article></main></body></html>', 'API Guide');
    await extractsNormally(`<html><body>${article()}<svg viewBox="0 0 24 24"><path d="M1 2"/><circle cx="1" cy="2" r="3"/><path d="M3 4"/></svg></body></html>`, 'Title');
    await extractsNormally(`<html><body><svg style="display:none">${'<path d="M1 2"/>'.repeat(120)}</svg>${article()}</body></html>`, 'Title');
  });

  it('does not leak script source or drop visible text when the page starts with İ, in the helper and through the tool', async () => {
    // The 79 'x's put a shifted offset exactly on a later '<p>', which was misread as a script open and dropped the rest.
    const body = (lead: string) => lead.repeat(100) + '<script>JUNK</script>' + 'x'.repeat(79) + '<p>DROPME_TEXT_HERE!</p>TAIL_OK';
    for (const lead of ['İ', 'q']) { // 'q' does not change length when lowercased: it isolates the aliasing as the defect
      const t = stripToText(body(lead));
      expect(t).toContain('DROPME_TEXT_HERE');
      expect(t).not.toContain('JUNK');
    }
    const r = await fetchWith(`<html><body>${body('İ')}${div(200)}y${close(200)}</body></html>`);
    expect(r.isError).toBeFalsy();
    expect(r.text).toContain('simplified extraction');
    expect(r.text).toContain('DROPME_TEXT_HERE');
    expect(r.text).not.toContain('JUNK');
  });
});

describe('telling the model when it did not see everything', () => {
  const noticeParts = { moreHint: expect.stringMatching(MORE_HINT), unit: 'chars' };
  const NOT_RETIRED = (text: string) => { expect(text).not.toContain('[body truncated at 5MB]'); expect(text).not.toContain('[output truncated: showing'); };

  it('says how much of a too-complex page it kept, and that the 5MB cut-off also happened', async () => {
    const adversarial = '<html><body>' + '<'.repeat(200_000);
    const r = await fetchWith(adversarial);
    expect(r.isError).toBeFalsy();
    // WHY: the 200KB scan cap has a KNOWN total (the HTML received), so total must be that number, not null.
    expect(r.bounds).toEqual({ shown: 200_000, total: adversarial.length, ...noticeParts });
    expect(r.text).toContain(`showing 200000 of ${adversarial.length} chars`);
    NOT_RETIRED(r.text);

    // Over 5MB AND still too complex: only one `bounds` fits on a result and the tighter cap wins, so the 5MB fact stays plain prose.
    const oversized = '<html><body>' + '<div>x</div>'.repeat(500_000);
    const big = await fetchWith(oversized, 'https://example.com/huge');
    expect(big.text).toContain('simplified extraction');
    expect(big.text.length).toBeLessThan(oversized.length);
    expect(big.bounds).toMatchObject({ shown: 200_000, total: 5 * 1024 * 1024, unit: 'chars' });
    expect(big.text).toContain('cut off at the 5MB fetch cap');
    NOT_RETIRED(big.text);
  });

  it('declares the 5MB cap with an unknown total, in one unit, even for text whose characters are not one byte', async () => {
    const r = await fetchWith(plain('a'.repeat(6 * 1024 * 1024)), 'https://example.com/huge.txt');
    expect(r.bounds).toEqual({ shown: 5 * 1024 * 1024, total: null, ...noticeParts });
    // The notice must be the one the shared helpers compose (so no number is hardcoded here).
    const t = truncateOutput(`Source: https://example.com/huge.txt\n\n${'a'.repeat(5 * 1024 * 1024)}`, { maxChars: 30_000 });
    const notice = composeNotice(r.bounds, t.truncated ? { shown: t.text.length, total: t.totalChars } : null, undefined);
    expect(r.text).toBe(`<untrusted-content source="WebFetch">\n${t.text}\n</untrusted-content>` + notice); // notice stays OUTSIDE the untrusted tag
    expect(r.text).toMatch(/5242880 chars \(more may exist/);
    expect(r.text).not.toMatch(/5242880 bytes|at least 5242880/);
    NOT_RETIRED(r.text);

    // WHY: 2,000,000 x '你' is 6,000,000 bytes, so the 5MB cut lands mid-character and decodes to 1,747,627 units; a notice once claimed BYTES beside CHARS of the same text.
    const cjk = '你'.repeat(2_000_000);
    expect(Buffer.byteLength(cjk, 'utf8')).toBe(6_000_000);
    const decoded = Buffer.from(cjk, 'utf8').subarray(0, 5 * 1024 * 1024).toString('utf8'); // computed independently of the source
    const c = await fetchWith(plain(cjk), 'https://example.com/huge-cjk.txt');
    expect(c.bounds).toEqual({ shown: decoded.length, total: null, ...noticeParts });
    const units = c.text.slice(c.text.lastIndexOf('\n[')).match(/\d[\d,]* (chars|bytes)/g) ?? [];
    expect(units.length).toBeGreaterThan(0);
    expect(units.every((m) => m.endsWith('chars'))).toBe(true);
  });

  it('does not overstate what was shown when a >5MB page extracts to one short article', async () => {
    // Padding sits in an HTML comment, inert to the guard and Readability; `shown` once claimed the 5MB cap, telling the model it had seen everything.
    const page = `<html><head><title>Padded</title></head><body><article><h1>Article</h1><p>Short real article.</p></article><!--${'x'.repeat(6_000_000)}--></body></html>`;
    const r = await fetchWith(page, 'https://example.com/padded-article');
    expect(r.text).toContain('Short real article.');
    expect(r.bounds).toMatchObject({ total: null, unit: 'chars' });
    expect(r.bounds!.shown).toBeLessThan(10_000);
    expect(r.text).not.toMatch(/showing 5242880/);
    expect(r.text).toContain('cut off at the 5MB fetch cap');
  });
});

describe('an empty extraction is explained honestly', () => {
  const NOT_CLEAR = /isn't clear why|is not clear why/i;
  it('tells a genuinely short page apart from a JavaScript shell and from an unexplained blank, never asserting a cause it has not established', async () => {
    const short = await fetchWith('<html><body><h1>Hi</h1></body></html>');
    expect(short.isError).toBeFalsy();
    expect(short.text).toMatch(/short|mostly-empty/i);
    expect(short.text).not.toMatch(/JavaScript-rendered/i);
    expect(short.text).not.toMatch(NOT_CLEAR);

    // Empty #__next root + __NEXT_DATA__ + enough markup to push density under 10%, with NO body content.
    const shell = '<html><head><title>App Shell</title></head><body>' + '<div class="pad-0123456789012345678901234567890123456789"></div>'.repeat(250)
      + '<div id="__next"></div><script id="__NEXT_DATA__" type="application/json">' + JSON.stringify({ x: 'y'.repeat(500) }) + '</script></body></html>';
    const js = await fetchWith(shell);
    expect(js.text).toMatch(/JavaScript-rendered/i);
    expect(js.text).toMatch(/WebSearch/); // a concrete next step
    expect(js.text).not.toMatch(/short|mostly-empty/i);
    expect(js.text).not.toMatch(NOT_CLEAR);

    // A long <title> (counted by the density check, never fed to Readability) + empty body, no JS markers: "not clear why", NEVER "requires JavaScript".
    const unclear = await fetchWith(`<html><head><title>${'word '.repeat(150)}</title></head><body></body></html>`);
    expect(unclear.text).toMatch(NOT_CLEAR);
    expect(unclear.text).toMatch(/WebSearch/);
    expect(unclear.text).not.toMatch(/JavaScript-rendered|genuinely short|mostly-empty/i);
  });

  it('keeps the JS-rendered warning when extraction is NOT thin', async () => {
    const r = await fetchWith(fixture('vitest-config.html'), 'https://example.com/vitest-config-full');
    expect(r.isError).toBeFalsy();
    expect(r.text).toMatch(/JavaScript-rendered/i);
    expect(r.text).toMatch(/section you expected is absent/);
  });

  it('flags pages whose content never reaches an HTTP client, but not server-rendered ones of similar shape', () => {
    const vitest = fixture('vitest-config.html');
    expect(looksJsRendered(vitest)).toBe(true);
    // WHY: a leading 'İ' run (any Turkish page) once pushed the ratio past the floor and silently turned the disclosure off.
    expect(looksJsRendered('İ'.repeat(60) + vitest)).toBe(true);
    expect(looksJsRendered(fixture('asyncio.html'))).toBe(false); // same extraction ratio: the discriminator is text density plus framework markers
    expect(looksJsRendered('<html><body><h1>Hi</h1><p>Some words here.</p></body></html>')).toBe(false);
    // A Next.js hydration blob in the denominator once deflated density to 7% and flagged a complete page.
    const prose = '<article><h1>Guide</h1>' + '<p>Real server-rendered paragraph content that is complete and present. </p>'.repeat(60) + '</article>';
    expect(looksJsRendered(`<html><body><div id="__next">${prose}</div><script id="__NEXT_DATA__" type="application/json">{"props":{"pageProps":"${'x'.repeat(52_000)}"}}</script></body></html>`)).toBe(false);
  });
});

describe('telling the model whether a #fragment exists on the page', () => {
  const vitest = fixture('vitest-config.html');
  const page = (body: string) => `<html><body>${body}</body></html>`;

  it('separates absent (never in the HTML), dropped (in the HTML, lost in extraction) and found (with its section)', () => {
    expect(resolveFragment(vitest, '## Config Options\n\ntext', 'include').kind).toBe('absent');
    expect(resolveFragment(vitest, '# Nothing relevant here', 'config-options').kind).toBe('dropped');
    // VitePress headings carry a trailing anchor link, so matching must go through the href, not a slug of the heading text.
    const md = '## Intro\n\nfirst\n\n## Config Options [​](#config-options)\n\nthe body\n\n## After\n\nlast';
    const found = resolveFragment(vitest, md, 'config-options');
    expect(found).toMatchObject({ kind: 'found', exactCase: true });
    if (found.kind === 'found') { expect(found.section).toContain('the body'); expect(found.section).not.toContain('last'); }
  });

  it.each([
    ['a single-quoted id', "<h2 id='alpha'>Alpha</h2>", 'alpha'],
    ['an unquoted id', '<h2 id=beta>Beta</h2>', 'beta'],
    ['a legacy <a name>', '<a name="gamma"></a><h2>Gamma</h2>', 'gamma'],
    ['an uppercase ID attribute', '<h2 ID="upattr">Section</h2>', 'upattr'],
    ['an uppercase NAME attribute', '<a NAME="legacyU"></a><h2>Legacy</h2>', 'legacyU'],
    ['an id past a ">" inside another attribute value', '<a title="a>b" id="realid"></a>', 'realid'],
    ['an id past a ">" in an onclick handler', '<div onclick="if(a>b)f()" id="clickid"></div>', 'clickid'],
  ])('finds %s', (_n, body, id) => { expect(resolveFragment(page(body), '# irrelevant', id).kind).not.toBe('absent'); });

  // Each of these once produced a fabricated anchor that turned a correct "absent" into a false "dropped".
  it.each([
    ['data-id', '<div data-id="ghost">text</div>', 'ghost'],
    ['id= inside another attribute value', '<a href="/page?id=42">link</a>', '42'],
    ['id= assigned inside a script body', '<script>el.id = "jsassigned"; var s = "id=leaked";</script>', 'jsassigned'],
    ['id= inside an HTML comment', '<!-- id="commented" --><p>text</p>', 'commented'],
    ['an id inside a textarea (raw text)', '<textarea><a id="tafake"></textarea>', 'tafake'],
  ])('does not treat %s as a real anchor', (_n, body, id) => { expect(resolveFragment(page(body), '# Nothing relevant', id).kind).toBe('absent'); });

  it('matches ids by exact case first, then case-insensitively and says so; "absent" says when the body was cut at 5MB', () => {
    expect(resolveFragment(page('<h2 id="Foo">Foo</h2><h2 id="foo">also foo</h2>'), '## Foo', 'Foo')).toMatchObject({ kind: 'found', exactCase: true });
    expect(resolveFragment(page('<h2 id="Foo">Foo</h2>'), '## Foo', 'foo')).toMatchObject({ kind: 'found', exactCase: false });
    for (const cut of [false, true]) expect(resolveFragment(page('no anchors here'), '', 'missing', cut)).toEqual({ kind: 'absent', bodyTruncated: cut });
  });

  it('resolves quickly against thousands of <a> tags with no name=', () => {
    const body = page(('<a href="#">' + 'x'.repeat(660) + '</a>').repeat(7000));
    const t0 = cpuMs();
    expect(resolveFragment(body, '# nothing relevant', 'section').kind).toBe('absent');
    expect(cpuMs() - t0).toBeLessThan(1000);
  });

  it('sees an id on a script element\'s own opening tag and every id in the real document, in the helper and the tool', async () => {
    expect(resolveFragment(vitest, '# irrelevant heading', 'check-dark-mode').kind).not.toBe('absent');
    const r = await fetchWith(vitest, 'https://example.com/config#check-dark-mode');
    expect(r.isError).toBeFalsy();
    expect(r.text).not.toMatch(/contains no anchor named/); // the honest verdict is "dropped"
    const ids = new Set<string>();
    for (const el of parseHTML(vitest).document.querySelectorAll('[id]')) { const id = el.getAttribute('id'); if (id) ids.add(id); }
    expect(ids.size).toBe(12); // counts alone prove nothing: every one must resolve
    for (const id of ids) expect(resolveFragment(vitest, '# irrelevant heading', id).kind).not.toBe('absent');
  });
});
