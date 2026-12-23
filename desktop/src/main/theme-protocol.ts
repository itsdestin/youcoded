import { protocol } from 'electron';
import path from 'path';
import { readFile } from 'fs/promises';
import { findThemeFile } from './theme-files';

// Rigs are fetched as text across origins, so responses need CORS as well as the scheme's corsEnabled.
const CORS_HEADERS = { 'Access-Control-Allow-Origin': '*' };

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
    const file = await findThemeFile(url.hostname, url.pathname.replace(/^\//, ''));
    if (file === 'forbidden') return new Response('Forbidden', { status: 403, headers: CORS_HEADERS });
    if (file === 'missing') return new Response('Not Found', { status: 404, headers: CORS_HEADERS });
    try {
      const data = await readFile(file);
      const ext = path.extname(url.pathname).toLowerCase();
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
