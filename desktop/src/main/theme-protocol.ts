import { protocol } from 'electron';
import path from 'path';
import os from 'os';
import { readFile, realpath } from 'fs/promises';

const THEMES_DIR = path.join(os.homedir(), '.claude', 'wecoded-themes');
// Rigs are fetched as text across origins, so responses need CORS as well as the scheme's corsEnabled.
const CORS_HEADERS = { 'Access-Control-Allow-Origin': '*' };
const SAFE_SLUG = /^[a-z0-9_]+(?:-[a-z0-9_]+)*$/;

function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

const MIME_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.css': 'text/css',
  '.json': 'application/json',
};

/** Serves theme-asset://<slug>/<path>. Call before any window is created. */
export function registerThemeProtocol(): void {
  protocol.handle('theme-asset', async (request) => {
    const url = new URL(request.url);
    const slug = url.hostname;
    // The hostname is untrusted and becomes a folder name.
    if (!SAFE_SLUG.test(slug)) {
      return new Response('Forbidden', { status: 403, headers: CORS_HEADERS });
    }
    // A malformed escape throws; answer 404 with CORS headers like any missing asset.
    let assetPath: string;
    try {
      assetPath = decodeURIComponent(url.pathname.replace(/^\//, ''));
    } catch {
      return new Response('Not Found', { status: 404, headers: CORS_HEADERS });
    }
    const themePath = path.resolve(THEMES_DIR, slug);
    const resolvedPath = path.resolve(themePath, assetPath);

    if (!isWithin(THEMES_DIR, themePath) || !isWithin(themePath, resolvedPath)) {
      return new Response('Forbidden', { status: 403, headers: CORS_HEADERS });
    }

    try {
      // This scheme is public: confine by real paths, not just text.
      const [rootReal, themeReal, assetReal] = await Promise.all([
        realpath(THEMES_DIR), realpath(themePath), realpath(resolvedPath),
      ]);
      if (!isWithin(rootReal, themeReal) || !isWithin(themeReal, assetReal)) {
        return new Response('Forbidden', { status: 403, headers: CORS_HEADERS });
      }
      const data = await readFile(assetReal);
      const ext = path.extname(resolvedPath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';
      return new Response(data, {
        status: 200,
        headers: { ...CORS_HEADERS, 'Content-Type': contentType },
      });
    } catch {
      return new Response('Not Found', { status: 404, headers: CORS_HEADERS });
    }
  });
}
