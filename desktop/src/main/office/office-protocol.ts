import { net, protocol } from 'electron';
import { lookup as dnsLookup } from 'node:dns/promises';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { readEditorSettings } from './editor-settings';
import { copyToMedia, downloadToMedia, pictureRequestVia, uploadToMedia, type PictureRequest, type ResolveHost } from './office-pictures';
import type { createSessions } from './office-sessions';
import { setPhoneDoorHandler } from './office-phone-door';
import { createThemeFonts, currentThemeFontLinks, type ThemeFonts } from './theme-fonts';

// Not exported: main.ts, the frame guard and the pin test spell 'office' themselves on purpose.
const OFFICE_SCHEME = 'office';
// No network: the editor must not be able to send a document anywhere. 'self' (not office:) seals each document's
// origin from the others; unsafe-eval is needed by sdkjs. Navigation is handled by office-frame-guard.ts.
export const OFFICE_CSP =
  "default-src 'self' data: blob: 'unsafe-inline' 'unsafe-eval'; connect-src 'self' data: blob:; img-src 'self' data: blob:; font-src 'self' data:; form-action 'none'; base-uri 'none'";

export const MEDIA_CSP = "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'";

const MIME: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.otf': 'font/otf',
  '.emf': 'image/emf',
  '.wmf': 'image/wmf',
  '.dic': 'text/plain',
  '.aff': 'text/plain',
};

const notFound = () => new Response('not found', { status: 404 });

// Realpath confinement. It is also the ONLY guard against traversal: %2f and %5c survive URL parsing and become ../
// only after decodeURIComponent.
async function serveConfined(base: string, rel: string): Promise<Response> {
  const root = await realpath(base).catch(() => null);
  if (!root) return notFound();
  const full = await realpath(path.resolve(root, '.' + path.sep + rel)).catch(() => null);
  if (!full || (full !== root && !full.startsWith(root + path.sep))) return notFound();
  const data = await readFile(full).catch(() => null);
  if (!data) return notFound();
  return new Response(data, {
    headers: { 'content-type': MIME[path.extname(full).toLowerCase()] ?? 'application/octet-stream' },
  });
}

/**
 * yc-fonts/css and yc-fonts/file: the theme font served from the editor's own origin (its CSP allows only 'self');
 * main fetches from Google's hosts.
 */
async function serveFont(fonts: ThemeFonts | undefined, kind: string, u: string | null): Promise<Response> {
  if (!fonts || !u) return notFound();
  if (kind === 'css') {
    const css = await fonts.fetchFontCss(u);
    return css === null ? notFound() : new Response(css, { headers: { 'content-type': 'text/css' } });
  }
  const file = kind === 'file' ? await fonts.fetchFontFile(u) : null;
  return file ? new Response(file.data, { headers: { 'content-type': file.type } }) : notFound();
}

type HandlerDeps = {
  root: string;
  sessions: ReturnType<typeof createSessions>;
  fonts?: ThemeFonts;
  download?: PictureRequest;
  resolveHost?: ResolveHost;
  /** Test seam. */
  downloadTimeoutMs?: number;
  editorSettings?: () => Promise<Record<string, string>>;
};

/** no-store: the same request must copy again after a reopen. */
const mediaName = (name: string | null) =>
  name === null ? notFound() : new Response(name, { headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' } });

export function officeRequestHandler(deps: HandlerDeps) {
  return async (req: Request): Promise<Response> => {
    const u = new URL(req.url);
    // The token is the hostname, so browser same-origin rules keep documents apart.
    const s = deps.sessions.get(u.hostname);
    // Decided on the decoded route: asc%2Fdocmedia reaches pictures too.
    let docMedia = false;
    let res: Response;
    if (!s) res = notFound();
    else {
      try {
        const rel = decodeURIComponent(u.pathname).replace(/^\/+/, '') || 'index.html';
        // yc-early.js seeds localStorage from this; no-store so changes reach the next document.
        if (rel === 'yc-settings.json') res = Response.json(deps.editorSettings ? await deps.editorSettings() : {}, { headers: { 'cache-control': 'no-store' } });
        else if (rel === 'yc-fonts/css' || rel === 'yc-fonts/file') res = await serveFont(deps.fonts, rel.slice('yc-fonts/'.length), u.searchParams.get('u'));
        // Dropped pictures, answered in a document server's upload shape so sdkjs's web path works.
        else if (rel.startsWith('upload/')) {
          const name = await uploadToMedia(s, req);
          res = name === null ? notFound() : Response.json({ [`media/${name}`]: `${u.protocol}//${u.host}/asc/docmedia/media/${name}` }, { headers: { 'cache-control': 'no-store' } });
        } else if (rel.startsWith('asc/copy-to-media/')) res = mediaName(await copyToMedia(s, rel.slice('asc/copy-to-media/'.length)));
        else if (rel.startsWith('asc/download-to-media/'))
          res = mediaName(deps.download && deps.resolveHost ? await downloadToMedia(s, rel.slice('asc/download-to-media/'.length), { request: deps.download, resolve: deps.resolveHost, timeoutMs: deps.downloadTimeoutMs }) : null);
        else if (rel.startsWith('asc/docmedia/')) {
          docMedia = true;
          res = await serveConfined(s.temp, rel.slice('asc/docmedia/'.length));
        }
        else if (rel.startsWith('asc/dictionaries/'))
          res = await serveConfined(path.join(deps.root, 'editors', 'dictionaries'), rel.slice('asc/dictionaries/'.length));
        else res = await serveConfined(path.join(deps.root, 'editors'), rel);
      } catch {
        res = notFound();
      }
    }
    // Headers on 404 too.
    const h = new Headers(res.headers);
    // Pictures may come from the web and an SVG can carry script: sandboxed.
    h.set('Content-Security-Policy', docMedia ? MEDIA_CSP : OFFICE_CSP);
    // Stops MIME sniffing into script or HTML.
    h.set('X-Content-Type-Options', 'nosniff');
    return new Response(res.body, { status: res.status, headers: h });
  };
}

export const officeEditorSettings = (userData: string) => () => readEditorSettings(userData);

/** net.fetch uses the system proxy; cached under userData so later opens work offline. */
export function officeThemeFonts(userData: string, claudeDir: string): ThemeFonts {
  return createThemeFonts({
    cacheDir: path.join(userData, 'office-font-cache'),
    fetch: (u, init) => net.fetch(u, init),
    themeFontLinks: () => currentThemeFontLinks(claudeDir),
  });
}

export function registerOfficeProtocol(deps: HandlerDeps): void {
  // Electron's net uses the system proxy; checks are in office-pictures.ts.
  const handler = officeRequestHandler({
    download: pictureRequestVia((o) => net.request(o as unknown as Electron.ClientRequestConstructorOptions)),
    resolveHost: async (host) => (await dnsLookup(host, { all: true, verbatim: true })).map((a) => a.address),
    ...deps,
  });
  setPhoneDoorHandler(handler, path.join(deps.root, 'editors'));
  protocol.handle(OFFICE_SCHEME, handler);
}
