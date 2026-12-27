// The comment files a save puts into a project's history, although the rest of this app's folder stays out of it.
import fs from 'node:fs';
import path from 'node:path';
import { cannotTravel, COMMENTS_DIR, isCommentsSidecar, neverSyncRule } from './inbound';

/** Every `.youcoded/comments/**.json` of the project that may travel. Real files in real folders only: a shortcut is never followed. */
export async function commentsToSave(root: string): Promise<Array<{ path: string; about: string }>> {
  const out: Array<{ path: string; about: string }> = [];
  const realDir = async (rel: string): Promise<boolean> => fs.promises.lstat(path.join(root, rel)).then((s) => s.isDirectory(), () => false /* benign: no such folder */);
  const walk = async (rel: string): Promise<void> => {
    for (const e of await fs.promises.readdir(path.join(root, rel), { withFileTypes: true })) {
      const at = `${rel}/${e.name}`;
      if (e.isDirectory()) { if (at !== '.youcoded/comments/.pending') await walk(at); }
      else if (e.isFile() && isCommentsSidecar(at) && !cannotTravel(at) && !neverSyncRule(at)) out.push({ path: at, about: at.slice(COMMENTS_DIR.length, -'.json'.length) });
    }
  };
  if (await realDir('.youcoded') && await realDir('.youcoded/comments')) await walk('.youcoded/comments');
  return out;
}
