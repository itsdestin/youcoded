// Finds a file inside an installed theme's own folder, for the computer's windows (theme-protocol.ts) and for paired
// screens (remote-theme-files.ts).
import path from 'path';
import os from 'os';
import { realpath } from 'fs/promises';

const THEMES_DIR = path.join(os.homedir(), '.claude', 'wecoded-themes');
const SAFE_SLUG = /^[a-z0-9_]+(?:-[a-z0-9_]+)*$/;

function isWithin(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** The real path, or why not. Both names are untrusted; `encodedPath` is still percent-encoded. */
export async function findThemeFile(slug: string, encodedPath: string): Promise<string | 'forbidden' | 'missing'> {
  if (!SAFE_SLUG.test(slug)) return 'forbidden';
  let assetPath: string;
  try { assetPath = decodeURIComponent(encodedPath); } catch { return 'missing'; } // benign: a malformed escape names no file
  const themePath = path.resolve(THEMES_DIR, slug);
  const resolvedPath = path.resolve(themePath, assetPath);
  if (!isWithin(THEMES_DIR, themePath) || !isWithin(themePath, resolvedPath)) return 'forbidden';
  try {
    // By real paths too, not just text: a link may point out of the folder.
    const [rootReal, themeReal, assetReal] = await Promise.all([realpath(THEMES_DIR), realpath(themePath), realpath(resolvedPath)]);
    return isWithin(rootReal, themeReal) && isWithin(themeReal, assetReal) ? assetReal : 'forbidden';
  } catch { return 'missing'; } // benign: no such file
}
