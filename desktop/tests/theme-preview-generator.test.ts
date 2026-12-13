// Pins generateThemePreview's contract: HTML built from the manifest (escaping, asset embedding, CSS sanitising), the hidden sandboxed window, and its empty-capture / cleanup error paths.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

// Shared handle so each test can steer the fake window.
const h = vi.hoisted(() => ({
  opts: null as any,
  loadedUrl: '' as string,
  destroyed: 0,
  ready: true as boolean,
  image: null as any,
  loadError: null as Error | null,
}));

vi.mock('electron', () => ({
  BrowserWindow: class {
    webContents = {
      executeJavaScript: async () => h.ready,
      capturePage: async () => h.image,
    };
    constructor(opts: any) { h.opts = opts; h.destroyed = 0; }
    async loadURL(url: string) {
      if (h.loadError) throw h.loadError;
      h.loadedUrl = url;
    }
    destroy() { h.destroyed++; }
  },
}));

import { generateThemePreview } from '../src/main/theme-preview-generator';

const goodImage = (len = 500) => ({
  isEmpty: () => false,
  getSize: () => ({ width: 800, height: 500 }),
  toPNG: () => Buffer.alloc(len, 1),
});

const html = () => decodeURIComponent(h.loadedUrl.replace('data:text/html;charset=utf-8,', ''));

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'theme-preview-'));
  h.opts = null; h.loadedUrl = ''; h.destroyed = 0; h.ready = true; h.image = goodImage(); h.loadError = null;
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('generateThemePreview', () => {
  it('writes preview.png into the theme dir and returns its path', async () => {
    const out = await generateThemePreview(dir, { name: 'X', tokens: {} });
    expect(out).toBe(path.join(dir, 'preview.png'));
    expect(fs.readFileSync(out).length).toBe(500);
    expect(h.destroyed).toBe(1);
  });

  it('uses a hidden, sandboxed, non-node window', async () => {
    await generateThemePreview(dir, { tokens: {} });
    expect(h.opts.show).toBe(false);
    expect(h.opts.webPreferences).toMatchObject({ sandbox: true, contextIsolation: true, nodeIntegration: false });
  });

  it('rejects an empty capture, writes nothing, and still destroys the window', async () => {
    h.image = { isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }), toPNG: () => Buffer.alloc(0) };
    await expect(generateThemePreview(dir, { tokens: {} })).rejects.toThrow(/empty\/tiny PNG/);
    expect(fs.existsSync(path.join(dir, 'preview.png'))).toBe(false);
    expect(h.destroyed).toBe(1);
  });

  it('rejects a tiny (<150 byte) PNG even if not flagged empty', async () => {
    h.image = goodImage(149);
    await expect(generateThemePreview(dir, { tokens: {} })).rejects.toThrow(/149 bytes/);
    h.image = goodImage(150);
    await expect(generateThemePreview(dir, { tokens: {} })).resolves.toContain('preview.png');
  });

  it('propagates load failures and destroys the window', async () => {
    h.loadError = new Error('boom');
    await expect(generateThemePreview(dir, { tokens: {} })).rejects.toThrow('boom');
    expect(h.destroyed).toBe(1);
  });

  it('proceeds to capture after the 3s ready cap if the page never signals ready', async () => {
    vi.useFakeTimers();
    h.ready = false;
    const p = generateThemePreview(dir, { tokens: {} });
    await vi.advanceTimersByTimeAsync(3500);
    await expect(p).resolves.toContain('preview.png');
  });
});

describe('preview HTML', () => {
  it('emits tokens and shape values as CSS variables, with defaults for missing fields', async () => {
    await generateThemePreview(dir, { tokens: { accent: '#ff0000' }, shape: { 'radius-lg': '4px' } });
    const out = html();
    expect(out).toContain('--accent: #ff0000;');
    expect(out).toContain('--radius-lg: 4px;');
    expect(out).toContain('>Theme<'); // default name
    expect(out).toContain('>Dark<'); // dark defaults to true
    expect(out).toContain('var(--canvas)');
  });

  it('shows Light when dark is false (and keeps false rather than defaulting)', async () => {
    await generateThemePreview(dir, { dark: false });
    expect(html()).toContain('<span class="status-pill">Light</span>');
  });

  it('escapes the theme name', async () => {
    await generateThemePreview(dir, { name: '<script>alert("x")</script>&' });
    const out = html();
    expect(out).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;');
    expect(out).not.toContain('<script>alert');
  });

  it('strips dangerous custom_css via the shared sanitiser', async () => {
    await generateThemePreview(dir, { custom_css: 'body{color:red} @import url("https://evil/x.css");' });
    const out = html();
    expect(out).toContain('color:red');
    expect(out).not.toContain('evil');
  });

  it('applies pill bubbles and floating input layouts', async () => {
    await generateThemePreview(dir, { layout: { 'bubble-style': 'pill', 'input-style': 'floating' } });
    const out = html();
    expect(out).toContain('padding: 10px 18px');
    expect(out).toContain('border-radius: 20px');
    expect(out).toContain('box-shadow: 0 2px 12px');
  });

  it('uses a gradient as the body background and enables glass only with blur', async () => {
    await generateThemePreview(dir, {
      tokens: { panel: '#222' },
      background: { type: 'gradient', value: 'linear-gradient(red, blue)', 'panels-blur': 8, 'panels-opacity': 0.5 },
    });
    const out = html();
    expect(out).toContain('background: linear-gradient(red, blue);');
    expect(out).toContain('color-mix(in srgb, #222 50%, transparent)');
    expect(out).toContain('blur(8px)');

    await generateThemePreview(dir, { background: { type: 'gradient', value: 'linear-gradient(red, blue)' } });
    expect(html()).not.toContain('backdrop-filter');
  });

  it('does not enable glass when blur is set but there is no wallpaper/gradient', async () => {
    await generateThemePreview(dir, { background: { type: 'solid', 'panels-blur': 10 } });
    expect(html()).not.toContain('backdrop-filter');
  });

  it('embeds a wallpaper (relative path) as a data URI with the right mime type', async () => {
    fs.mkdirSync(path.join(dir, 'assets'));
    fs.writeFileSync(path.join(dir, 'assets', 'bg.png'), 'PNGDATA');
    await generateThemePreview(dir, { background: { type: 'image', value: 'assets/bg.png' } });
    const b64 = Buffer.from('PNGDATA').toString('base64');
    expect(html()).toContain(`data:image/png;base64,${b64}`);
  });

  it('resolves theme-asset:// wallpaper URLs and picks webp/jpeg mimes', async () => {
    fs.writeFileSync(path.join(dir, 'a.webp'), 'W');
    await generateThemePreview(dir, { background: { type: 'image', value: 'theme-asset://my-theme/a.webp' } });
    expect(html()).toContain('data:image/webp;base64,');

    fs.writeFileSync(path.join(dir, 'a.JPG'), 'J');
    await generateThemePreview(dir, { background: { type: 'image', value: 'a.JPG' } });
    expect(html()).toContain('data:image/jpeg;base64,');
  });

  it('falls back to the canvas colour when the wallpaper file is missing', async () => {
    await generateThemePreview(dir, { background: { type: 'image', value: 'missing.png' } });
    const out = html();
    expect(out).not.toContain('data:image');
    expect(out).toContain('background: var(--canvas);');
  });

  it('embeds an existing pattern SVG with the given/default opacity, and skips a missing one', async () => {
    fs.writeFileSync(path.join(dir, 'p.svg'), '<svg/>');
    await generateThemePreview(dir, { background: { pattern: 'p.svg', 'pattern-opacity': 0 } });
    let out = html();
    expect(out).toContain('data:image/svg+xml;base64,' + Buffer.from('<svg/>').toString('base64'));
    expect(out).toContain('opacity: 0;'); // 0 is honoured, not replaced by the default

    await generateThemePreview(dir, { background: { pattern: 'p.svg' } });
    expect(html()).toContain('opacity: 0.06;');

    await generateThemePreview(dir, { background: { pattern: 'nope.svg' } });
    out = html();
    expect(out).not.toContain('svg+xml');
  });

  // Pins the confinement fix: assets named by a theme must stay inside its folder.
  it('refuses wallpaper/pattern paths that escape the theme folder (../, absolute, symlink) but still reads in-folder ones', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'theme-outside-'));
    try {
      fs.writeFileSync(path.join(outside, 'secret.png'), 'SECRET');
      fs.writeFileSync(path.join(outside, 'secret.svg'), '<svg>SECRET</svg>');
      const secretB64 = Buffer.from('SECRET').toString('base64');

      const rel = path.relative(dir, path.join(outside, 'secret.png'));
      await generateThemePreview(dir, { background: { type: 'image', value: rel } });
      expect(html()).not.toContain(secretB64);

      await generateThemePreview(dir, { background: { type: 'image', value: path.join(outside, 'secret.png') } });
      expect(html()).not.toContain(secretB64);

      await generateThemePreview(dir, { background: { pattern: path.join(outside, 'secret.svg') } });
      expect(html()).not.toContain('svg+xml');

      fs.symlinkSync(path.join(outside, 'secret.png'), path.join(dir, 'link.png'));
      await generateThemePreview(dir, { background: { type: 'image', value: 'link.png' } });
      expect(html()).not.toContain(secretB64);

      fs.writeFileSync(path.join(dir, 'ok.png'), 'OK');
      await generateThemePreview(dir, { background: { type: 'image', value: 'ok.png' } });
      expect(html()).toContain(Buffer.from('OK').toString('base64'));
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});
