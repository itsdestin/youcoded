// Theme pictures for paired screens: GET /theme-files/<token>/<slug>/<path>. An <img> or a stylesheet cannot send a
// credential, so the path carries a token that belongs to one paired device and dies with an unpair.
import fs from 'fs';
import http from 'http';
import path from 'path';
import { findThemeFile } from './theme-files';

const PREFIX = '/theme-files/';
const ROUTE = /^\/theme-files\/([A-Za-z0-9_-]{43})\/([^/]+)\/(.+)$/;

/** Pictures only. */
const PICTURE_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
  '.gif': 'image/gif', '.avif': 'image/avif', '.svg': 'image/svg+xml',
};

/** The address a paired screen puts before `<slug>/<path>`. */
export const themeFilesBase = (token: string): string => `${PREFIX}${token}/`;

/** True when the request was a theme picture's, answered here. */
export function serveThemeFile(req: http.IncomingMessage, res: http.ServerResponse, isLiveToken: (token: string) => boolean): boolean {
  const url = (req.url || '').split('?')[0];
  if (!url.startsWith(PREFIX)) return false;
  const refuse = (code: number) => { res.writeHead(code, { 'Cache-Control': 'no-store' }); res.end(); };
  const m = ROUTE.exec(url);
  if (!m || (req.method !== 'GET' && req.method !== 'HEAD')) { refuse(404); return true; }
  const [, token, slug, rest] = m;
  if (!isLiveToken(token)) { refuse(403); return true; }
  void (async () => {
    const file = await findThemeFile(slug, rest);
    const type = PICTURE_TYPES[path.extname(file).toLowerCase()];
    if (file === 'forbidden' || file === 'missing' || !type) { refuse(404); return; }
    const stat = await fs.promises.stat(file);
    if (!stat.isFile()) { refuse(404); return; }
    const etag = `"${stat.size.toString(36)}-${Math.round(stat.mtimeMs).toString(36)}"`;
    const headers: Record<string, string> = {
      'Content-Type': type,
      'Cache-Control': 'private, no-cache',
      ETag: etag,
      'X-Content-Type-Options': 'nosniff',
      // An SVG opened by itself is a page on this app's own address, where the saved sign-in lives: run nothing in it.
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
    };
    if (req.headers['if-none-match'] === etag) { res.writeHead(304, headers); res.end(); return; }
    const data = req.method === 'HEAD' ? null : await fs.promises.readFile(file);
    res.writeHead(200, { ...headers, 'Content-Length': String(stat.size) });
    res.end(data ?? undefined);
  })().catch((err) => {
    console.warn('[remote-server] theme picture failed:', err instanceof Error ? err.message : err);
    if (!res.headersSent) refuse(404); else res.destroy();
  });
  return true;
}
