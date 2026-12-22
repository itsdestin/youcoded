// The theme's web font for the editors, whose CSP keeps them offline. Main fetches from Google's two font hosts only,
// caches under userData, and serves it on the editor's own origin.
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
type Bytes = Uint8Array<ArrayBuffer>;

const CSS_HOST = 'fonts.googleapis.com';
const FILE_HOST = 'fonts.gstatic.com';
/** Anything far bigger is not a font. */
const MAX_CSS_BYTES = 512 * 1024;
const MAX_FILE_BYTES = 10 * 1024 * 1024;
/** Google picks the font format by user agent; Chrome gets woff2. */
const USER_AGENT = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

const FONT_TYPES: Record<string, string> = {
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
};

function parse(u: string): URL | null {
  try { return new URL(u); } catch { return null; }
}

/**
 * Exact hostname, no userinfo or port: a text prefix test is fooled by googleapis.com.evil.com or
 * googleapis.com@evil.com.
 */
function allowed(u: string, host: string): URL | null {
  const url = parse(u);
  if (!url || url.protocol !== 'https:' || url.hostname !== host) return null;
  if (url.username || url.password || url.port) return null;
  if (host === CSS_HOST && url.pathname !== '/css2') return null;
  if (host === FILE_HOST && url.pathname.length < 2) return null;
  return url;
}

export function isAllowedFontUrl(u: string): boolean {
  return !!(allowed(u, CSS_HOST) || allowed(u, FILE_HOST));
}

/** Root-relative so one cached copy serves every token. Any other url() or @import is blanked. */
export function rewriteFontCss(css: string): string {
  return css
    .replace(/@import[^;]*;?/g, '')
    .replace(/url\(\s*(['"]?)([^'")]*)\1\s*\)/g, (_m, _q, u: string) =>
      allowed(u.trim(), FILE_HOST) ? `url("/yc-fonts/file?u=${encodeURIComponent(u.trim())}")` : 'url("data:,")');
}

/** Normalised like a browser's link.href. */
function normal(u: string): string | null {
  try { return new URL(u).href; } catch { return null; }
}

function referencedFiles(css: string): string[] {
  return [...css.matchAll(/\/yc-fonts\/file\?u=([^"')\s]+)/g)].flatMap((m) => {
    try { return [decodeURIComponent(m[1])]; } catch { return []; }
  });
}

const SLUG = /^[A-Za-z0-9_-]+$/;

/**
 * The current theme's Google stylesheet (and the builder's _preview). Read from theme files so the editor cannot name
 * one.
 */
export async function currentThemeFontLinks(claudeDir: string): Promise<string[]> {
  const read = async (f: string): Promise<Record<string, unknown> | null> => {
    try { return JSON.parse(await readFile(f, 'utf8')) as Record<string, unknown>; } catch { return null; }
  };
  const slug = (await read(path.join(claudeDir, 'youcoded-appearance.json')))?.theme;
  const slugs = [...(typeof slug === 'string' && SLUG.test(slug) ? [slug] : []), '_preview'];
  const links: string[] = [];
  for (const s of slugs) {
    const font = (await read(path.join(claudeDir, 'wecoded-themes', s, 'manifest.json')))?.font as Record<string, unknown> | undefined;
    const url = font?.['google-font-url'];
    if (typeof url === 'string' && allowed(url, CSS_HOST)) links.push(url);
  }
  return links;
}

export interface ThemeFonts {
  /** null when not allowed or unreachable. */
  fetchFontCss(u: string): Promise<string | null>;
  /** null when not allowed or unreachable. */
  fetchFontFile(u: string): Promise<{ data: Bytes; type: string } | null>;
}

export function createThemeFonts(deps: {
  cacheDir: string;
  fetch: FetchLike;
  themeFontLinks: () => Promise<string[]>;
}): ThemeFonts {
  const inflight = new Map<string, Promise<Bytes | null>>();
  /**
   * Not just a host check: any URL would be a channel out for a compromised editor, so only the current theme's
   * stylesheet and the files it references.
   */
  const referenced = new Set<string>();

  const cachePath = (u: string, ext: string) =>
    path.join(deps.cacheDir, createHash('sha256').update(u).digest('hex') + ext);

  async function download(u: string, max: number): Promise<Bytes | null> {
    // content-length can lie.
    const abort = new AbortController();
    try {
      // A redirect would bypass the host check.
      const res = await deps.fetch(u, { redirect: 'error', signal: abort.signal, headers: { 'user-agent': USER_AGENT } });
      if (!res.ok || !res.body) return null;
      if (Number(res.headers.get('content-length') ?? 0) > max) { abort.abort(); return null; }
      const reader = res.body.getReader();
      const parts: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > max) {
          abort.abort();
          await reader.cancel().catch(() => {});
          return null;
        }
        parts.push(value);
      }
      const data = new Uint8Array(size);
      let at = 0;
      for (const p of parts) { data.set(p, at); at += p.byteLength; }
      return data;
    } catch {
      return null; // offline, blocked, aborted or refused redirect: the editor keeps its fallback font
    }
  }

  /** Write-then-rename, or a half file reads as a cache hit. */
  function cached(u: string, file: string, max: number, transform?: (d: Bytes) => Bytes): Promise<Bytes | null> {
    const running = inflight.get(file);
    if (running) return running;
    const job = (async () => {
      const hit = await readFile(file).catch(() => null);
      if (hit) return Uint8Array.from(hit);
      const got = await download(u, max);
      if (!got) return null;
      const data = transform ? transform(got) : got;
      const part = `${file}.${randomBytes(6).toString('hex')}.part`;
      try {
        await mkdir(deps.cacheDir, { recursive: true });
        await writeFile(part, data);
        await rename(part, file);
      } catch {
        await rm(part, { force: true }).catch(() => {}); // a cache we cannot write is not an error
      }
      return data;
    })().finally(() => inflight.delete(file));
    inflight.set(file, job);
    return job;
  }

  return {
    async fetchFontCss(u) {
      const want = allowed(u, CSS_HOST) && normal(u);
      if (!want) return null;
      const current = (await deps.themeFontLinks().catch(() => [])).map(normal);
      if (!current.includes(want)) return null;
      const data = await cached(u, cachePath(u, '.css'), MAX_CSS_BYTES, (d) =>
        new TextEncoder().encode(rewriteFontCss(new TextDecoder().decode(d))));
      if (!data) return null;
      const css = new TextDecoder().decode(data);
      for (const f of referencedFiles(css)) referenced.add(f);
      return css;
    },
    async fetchFontFile(u) {
      if (!referenced.has(u)) return null;
      const url = allowed(u, FILE_HOST);
      const type = url && FONT_TYPES[path.posix.extname(url.pathname).toLowerCase()];
      if (!type) return null;
      const data = await cached(u, cachePath(u, path.posix.extname(url.pathname).toLowerCase()), MAX_FILE_BYTES);
      return data ? { data, type } : null;
    },
  };
}
