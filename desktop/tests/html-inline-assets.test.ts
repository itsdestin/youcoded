// @vitest-environment jsdom
// HTML-preview asset inlining: srcDoc frames have no base URL, so relative refs load only if inlined.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import * as platform from '../src/renderer/platform';
import { inlineLocalAssets, resolveRelativeRef } from '../src/renderer/components/artifact-views/html-inline-assets';

const readBinary = vi.fn();
beforeEach(() => {
  readBinary.mockReset();
  (window as any).claude = { artifacts: { readBinary } };
});

const b64 = (s: string) => btoa(unescape(encodeURIComponent(s)));

describe('resolveRelativeRef', () => {
  it('decodes percent-encoded names and tolerates malformed escapes', () => {
    expect(resolveRelativeRef('/proj/site/index.html', 'hero%20image.png?x=1')).toBe('/proj/site/hero image.png');
    expect(resolveRelativeRef('/proj/site/index.html', 'caf%C3%A9.css')).toBe('/proj/site/café.css');
    expect(resolveRelativeRef('/proj/site/index.html', '100%.css')).toBe('/proj/site/100%.css');
  });
  it('resolves siblings, subdirs, and parent traversal against the html dir', () => {
    expect(resolveRelativeRef('/proj/site/index.html', 'styles.css')).toBe('/proj/site/styles.css');
    expect(resolveRelativeRef('/proj/site/index.html', './js/game.js')).toBe('/proj/site/js/game.js');
    expect(resolveRelativeRef('/proj/site/index.html', '../shared/base.css')).toBe('/proj/shared/base.css');
    expect(resolveRelativeRef('C:\\proj\\index.html', 'a.css')).toBe('C:/proj/a.css');
  });
  it('strips query/fragment for the disk path', () => {
    expect(resolveRelativeRef('/p/index.html', 'a.css?v=2#x')).toBe('/p/a.css');
  });
});

describe('inlineLocalAssets', () => {
  it('inlines relative stylesheets and scripts, leaves absolute/remote refs alone', async () => {
    readBinary.mockImplementation(async (p: string) => {
      if (p.endsWith('styles.css')) return { ok: true, base64: b64('body{color:red}') };
      if (p.endsWith('game.js')) return { ok: true, base64: b64('console.log(1)') };
      return { ok: false };
    });
    const html = `<html><head>
      <link rel="stylesheet" href="styles.css">
      <link rel="stylesheet" href="https://cdn.example/x.css">
      <script src="game.js"></script>
      <script src="/abs/only.js"></script>
    </head><body>hi</body></html>`;
    const out = await inlineLocalAssets(html, '/proj/site/index.html');
    expect(out).toContain('<style>body{color:red}</style>');
    expect(out).toContain('console.log(1)');
    expect(out).not.toContain('src="game.js"');
    expect(out).toContain('https://cdn.example/x.css'); // remote untouched
    expect(out).toContain('/abs/only.js');              // absolute untouched
  });

  it('escapes a closing script tag inside an inlined script', async () => {
    readBinary.mockResolvedValue({ ok: true, base64: b64("document.write('<script src=x></script>')") });
    const out = await inlineLocalAssets('<html><head><script src="g.js"></script></head><body></body></html>', '/p/index.html');
    expect(out.match(/<\/script>/gi)?.length).toBe(1);
  });

  it('turns relative images into data URIs', async () => {
    readBinary.mockResolvedValue({ ok: true, base64: btoa('PNG!') });
    const out = await inlineLocalAssets('<img src="pic.png">', '/p/index.html');
    expect(out).toContain('data:image/png;base64,');
  });

  it('degrades to the original markup when fetches fail or nothing is relative', async () => {
    readBinary.mockResolvedValue({ ok: false });
    const html = '<link rel="stylesheet" href="gone.css"><p>x</p>';
    const out = await inlineLocalAssets(html, '/p/index.html');
    expect(out).toContain('href="gone.css"'); // failure leaves the ref in place
    const selfContained = '<p>self-contained</p>';
    expect(await inlineLocalAssets(selfContained, '/p/i.html')).toBe(selfContained);
  });
});

describe('inlineLocalAssets only pulls in the matching file type', () => {
  it('does not paste an arbitrary project file into a <style> or <script>', async () => {
    readBinary.mockImplementation(async () => ({ ok: true, base64: b64('SECRET TEXT') }));
    const html = '<html><head><link rel="stylesheet" href="../../notes/secret.txt"><link rel="stylesheet" href="ok.css"><script src="../keys.json"></script><script src="app.js"></script></head></html>';
    const out = await inlineLocalAssets(html, '/proj/site/index.html');
    expect(readBinary.mock.calls.map((c) => c[0]).sort()).toEqual(['/proj/site/app.js', '/proj/site/ok.css']);
    expect(out).toContain('href="../../notes/secret.txt"');   // left as written: it does not load, and leaks nothing
    expect(out).toContain('src="../keys.json"');
  });
});

describe('inlineLocalAssets stays light on a page with many pictures (card #378)', () => {
  it('asks for bytes, reads at most four files at once, and puts each picture in its own place', async () => {
    let open = 0, most = 0;
    readBinary.mockImplementation(async (p: string, opts: unknown) => {
      expect(opts).toEqual({ raw: true });
      most = Math.max(most, ++open);
      await new Promise((r) => setTimeout(r, p.endsWith('p0.png') ? 20 : 1)); // the first one finishes last
      open--;
      return { ok: true, bytes: Uint8Array.from(p, (c) => c.charCodeAt(0)) };
    });
    const html = Array.from({ length: 12 }, (_, i) => `<img src="p${i}.png">`).join('');
    const out = await inlineLocalAssets(html, '/s/index.html');
    const srcs = Array.from(new DOMParser().parseFromString(out, 'text/html').images).map((e) => e.getAttribute('src'));
    expect(srcs).toEqual(Array.from({ length: 12 }, (_, i) => `data:image/png;base64,${btoa(`/s/p${i}.png`)}`));
    expect(most).toBe(4);
  });

  it('asks for everything at once from a phone or remote browser, where each round trip is slow', async () => {
    vi.spyOn(platform, 'isRemoteMode').mockReturnValue(true);
    let open = 0, most = 0;
    readBinary.mockImplementation(async () => { most = Math.max(most, ++open); await new Promise((r) => setTimeout(r, 1)); open--; return { ok: false }; });
    await inlineLocalAssets(Array.from({ length: 12 }, (_, i) => `<img src="p${i}.png">`).join(''), '/s/index.html');
    vi.restoreAllMocks();
    expect(most).toBe(12);
  });

  it('stops reading once the preview is closed', async () => {
    let closed = false;
    readBinary.mockImplementation(async () => { closed = true; return { ok: true, bytes: new Uint8Array([1]) }; });
    const html = Array.from({ length: 20 }, (_, i) => `<img src="p${i}.png">`).join('');
    expect(await inlineLocalAssets(html, '/s/index.html', () => closed)).toBe(html);
    expect(readBinary.mock.calls.length).toBeLessThanOrEqual(4);
  });
});

describe('pictures and fonts named inside a linked stylesheet', () => {
  const files: Record<string, string> = {
    '/proj/site/css/main.css': `body{background:url("../img/bg.png")} @font-face{font-family:x;src:url(fonts/a.woff2) format('woff2')} i{background:url( '../img/bg.png' )}
a{background:url(https://cdn.example/x.png)} b{background:url(data:image/png;base64,AA==)} c{background:url(../../notes/secret.txt)} d{filter:url(#blur)}`,
    '/proj/site/img/bg.png': 'PNG',
    '/proj/site/css/fonts/a.woff2': 'WOFF',
  };
  const serve = () => readBinary.mockImplementation(async (p: string) => (p in files ? { ok: true, base64: b64(files[p]) } : { ok: false }));
  const page = '<html><head><link rel="stylesheet" href="css/main.css"></head><body></body></html>';

  it('carries them along, found from the stylesheet\'s own folder', async () => {
    serve();
    const out = await inlineLocalAssets(page, '/proj/site/index.html');
    expect(out).toContain(`background:url("data:image/png;base64,${btoa('PNG')}")`);
    expect(out).toContain(`src:url("data:font/woff2;base64,${btoa('WOFF')}") format('woff2')`);
    expect(out).not.toContain('bg.png');
    // Web, data and in-page addresses stay, and no other kind of file is read.
    for (const kept of ['url(https://cdn.example/x.png)', 'url(data:image/png;base64,AA==)', 'url(../../notes/secret.txt)', 'url(#blur)']) expect(out).toContain(kept);
    // The picture named twice is read once.
    expect(readBinary.mock.calls.map((c) => c[0]).sort()).toEqual(['/proj/site/css/fonts/a.woff2', '/proj/site/css/main.css', '/proj/site/img/bg.png']);
  });

  it('leaves an address as written when the file cannot be read', async () => {
    readBinary.mockImplementation(async (p: string) => (p.endsWith('.css') ? { ok: true, base64: b64('body{background:url(gone.png)}') } : { ok: false }));
    expect(await inlineLocalAssets(page, '/proj/site/index.html')).toContain('<style>body{background:url(gone.png)}</style>');
  });

  it('counts them in the same limit on how many files a page may pull in', async () => {
    const css = Array.from({ length: 60 }, (_, i) => `.c${i}{background:url(p${i}.png)}`).join('');
    readBinary.mockImplementation(async (p: string) => ({ ok: true, base64: b64(p.endsWith('.css') ? css : 'P') }));
    await inlineLocalAssets(page, '/proj/site/index.html');
    expect(readBinary).toHaveBeenCalledTimes(40);
  });
  it('does not copy one large picture into the page without end', async () => {
    const css = Array.from({ length: 100 }, (_, i) => `.c${i}{background:url(sprite.png)}`).join('');
    readBinary.mockImplementation(async (p: string) => ({ ok: true, base64: b64(p.endsWith('.css') ? css : 'P'.repeat(200_000)) }));
    const out = await inlineLocalAssets(page, '/proj/site/index.html');
    expect(out).toContain('.c0{background:url("data:image/png;base64,');
    expect(out.length).toBeLessThan(10_000_000);
    expect(out).toContain('.c99{background:url(sprite.png)}');
  });
});
