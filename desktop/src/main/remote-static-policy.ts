// Compression and caching policy for remote-access static files. Separate and dependency-free so tests can
// reach it (RemoteServer's handler is private and `http` is mocked there).

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'application/javascript',
  '.mjs': 'application/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

// Only text-ish payloads benefit. png/webp/ico/woff/woff2 are already compressed —
// re-compressing them burns CPU to make the bytes marginally larger.
const COMPRESSIBLE = new Set(['.html', '.js', '.mjs', '.css', '.json', '.svg']);

// Below this, framing + CPU cost outweighs the savings.
const MIN_COMPRESS_BYTES = 1024;

export type ContentEncoding = 'br' | 'gzip' | null;

export interface StaticAssetPolicy {
  contentType: string;
  cacheControl: string;
  /** Null when the client accepts nothing we support, or the type isn't worth compressing. */
  encoding: ContentEncoding;
}

export function mimeTypeFor(ext: string): string {
  return MIME_TYPES[ext.toLowerCase()] || 'application/octet-stream';
}

/**
 * Hashed files in `assets/` can be pinned forever. index.html must NOT be immutable (a client would be
 * stranded on a stale build); it is kept a week because its inline script checks the version and reloads.
 */
export function cacheControlFor(urlPath: string): string {
  const normalized = urlPath.replace(/\\/g, '/');
  if (/(^|\/)assets\//.test(normalized)) return 'public, max-age=31536000, immutable';
  return normalized === '/' || normalized === '/index.html' ? 'private, max-age=604800' : 'no-cache';
}

/** Brotli first. Its cost is acceptable only because callers cache the compressed bytes. */
export function negotiateEncoding(acceptEncoding: string | undefined): ContentEncoding {
  const accepted = (acceptEncoding || '').toLowerCase();
  if (accepted.includes('br')) return 'br';
  if (accepted.includes('gzip')) return 'gzip';
  return null;
}

export function staticAssetPolicy(
  urlPath: string,
  ext: string,
  acceptEncoding: string | undefined,
  byteLength: number,
): StaticAssetPolicy {
  const normalizedExt = ext.toLowerCase();
  const compressible = COMPRESSIBLE.has(normalizedExt) && byteLength >= MIN_COMPRESS_BYTES;
  return {
    contentType: mimeTypeFor(normalizedExt),
    cacheControl: cacheControlFor(urlPath),
    encoding: compressible ? negotiateEncoding(acceptEncoding) : null,
  };
}
