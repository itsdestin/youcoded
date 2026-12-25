import { pathToFileURL } from 'url';

/**
 * Whether a window may navigate to `url`: the app's own index.html (any query or hash), or the
 * dev server. Security: never widen to other file:// URLs, since the window carries the preload.
 */
export function isAppPageUrl(url: string, indexHtmlPath: string, devServerUrl: string): boolean {
  if (url === devServerUrl || url.startsWith(`${devServerUrl}/`) || url.startsWith(`${devServerUrl}?`)) return true;
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return false;
  }
  if (target.protocol !== 'file:') return false;
  const own = pathToFileURL(indexHtmlPath);
  try {
    const norm = (u: URL): string => {
      const p = decodeURIComponent(u.pathname);
      // Windows paths are case-insensitive, and Chromium may spell the drive
      // letter differently from Node.
      return process.platform === 'win32' ? p.toLowerCase() : p;
    };
    return norm(target) === norm(own);
  } catch {
    return false;
  }
}
