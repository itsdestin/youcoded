// File names directly inside one project folder, for "+ Add file"'s duplicate check. Names only,
// 1,000 a page from one snapshot; stops at the first folder, since files are listed first.
import type { FolderPage } from '../../../shared/artifacts/folder-page';

type ListFolder = (
  projectId: string, relDir: string,
  opts: { offset: number; limit: number; namesOnly: true; snapshot?: string },
) => Promise<FolderPage | { ok: false; error: string }>;

/** Names, or null when the folder could not be read (the caller then treats
 *  nothing as a collision — main still refuses to replace anything unnamed). */
export async function folderFileNames(listFolder: ListFolder, projectId: string, relDir: string): Promise<Set<string> | null> {
  const names = new Set<string>();
  let offset = 0;
  let snapshot: string | undefined;
  for (;;) {
    const res = await listFolder(projectId, relDir, { offset, limit: 1000, namesOnly: true, snapshot });
    if (!res?.ok) return null;
    for (const f of res.files) names.add(f.path.split('/').pop() ?? f.path);
    if (!res.hasMore || res.folders.length > 0) return names;
    offset += res.files.length;
    snapshot = res.snapshot;
  }
}
