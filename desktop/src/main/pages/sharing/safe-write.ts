// A page's package files are written and removed by relative path under the page's folder. If a folder INSIDE the page is a link
// (symlink or junction) to somewhere else, a write to `folder/file` would land in the linked place (code review, finding 12).
// A stranger's package cannot create the link, but the person, a synced folder or an assistant steered into it could.
import { promises as fs } from 'node:fs';
import path from 'node:path';

/** Throws when any folder between the page folder and the file's own name is a link, so nothing is written or removed through it. */
export async function assertNoLinkedParent(pageDir: string, rel: string): Promise<void> {
  const parts = rel.split('/').slice(0, -1);
  let cur = pageDir;
  for (const part of parts) {
    cur = path.join(cur, part);
    let st;
    try { st = await fs.lstat(cur); } catch { return; } // benign: a folder that does not exist yet cannot be a link; mkdir creates it plain
    if (st.isSymbolicLink()) throw new Error(`a folder inside the page is a link: ${part}`);
  }
}
