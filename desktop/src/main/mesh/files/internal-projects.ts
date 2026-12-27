// Folders the Mesh carries for the app itself, which are not the person's projects (service.ts #listedProjects).
import fs from 'fs';
import path from 'path';

/** The personal Pages folder (~/YouCoded/Personal/Pages). One fixed id on every device: devices that carry it find each other by it. */
export const PERSONAL_PAGES_ID = 'personal-pages';
/** The person's own files in ~/YouCoded/Personal; the app's folders there are left out (sync-spaces/personal-folders.ts). */
export const PERSONAL_FILES_ID = 'personal-files';
/** The helpers the person made (~/.youcoded/specialists). */
export const SPECIALISTS_ID = 'personal-specialists';
/** Installed themes (the wecoded-themes folder), carried only while "sync theme across devices" is on. */
export const THEMES_ID = 'personal-themes';
export const INTERNAL_PROJECT_IDS: ReadonlySet<string> = new Set([PERSONAL_PAGES_ID, PERSONAL_FILES_ID, SPECIALISTS_ID, THEMES_ID]);

const THEME_MAX_BYTES = 50 * 1024 * 1024;
/** What stays on this device in the themes folder: previews, sources and any theme over 50 MB. Looked at when the folder starts being carried. */
export async function themeExcludeLines(root: string): Promise<string[]> {
  const bytes = async (dir: string): Promise<number> => {
    let n = 0;
    for (const e of await fs.promises.readdir(dir, { withFileTypes: true })) {
      const at = path.join(dir, e.name); n += e.isDirectory() ? await bytes(at) : e.isFile() ? (await fs.promises.stat(at)).size : 0;
    }
    return n;
  };
  const big: string[] = [];
  try {
    for (const e of await fs.promises.readdir(root, { withFileTypes: true })) {
      if (e.isDirectory() && e.name !== '.youcoded' && await bytes(path.join(root, e.name)) > THEME_MAX_BYTES) big.push(`/${e.name.replace(/[*?\[\\]/g, '\\$&')}/`);
    }
  } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
  return ['/_preview/', '/_sources/', ...big];
}
