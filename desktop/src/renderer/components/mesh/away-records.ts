// Files and folders of a project that exist only on other devices, as the Files list's own entries.
import type { ArtifactRecord } from '../../../shared/artifacts/types';
import { folderPageFromRecords, type FolderSummary } from '../../../shared/artifacts/folder-page';
import type { MeshProjectFile } from '../../../shared/mesh-devices-types';

const parent = (p: string): string => p.slice(0, Math.max(0, p.lastIndexOf('/')));

const record = (path: string): ArtifactRecord => ({
  id: path, path, kind: 'internal', absolutePath: null, lastModified: '', status: 'active', versions: [], comments: [], tags: [], discovered: true,
} as ArtifactRecord);

/** `dir` null = the whole project; '' = its top folder. */
export function withAwayFiles(listed: ArtifactRecord[], files: ReadonlyMap<string, MeshProjectFile>, dir: string | null): ArtifactRecord[] {
  if (!files.size) return listed;
  const have = new Set(listed.map((a) => a.path.replace(/\\/g, '/')));
  const more = [...files].filter(([path, f]) => !f.hasOld && !have.has(path) && (dir === null || parent(path) === dir));
  return more.length ? [...listed, ...more.map(([path]) => record(path))] : listed;
}

/** A folder holding only such files is not on this disk either. */
export function withAwayFolders(listed: FolderSummary[], files: ReadonlyMap<string, MeshProjectFile>, dir: string): FolderSummary[] {
  if (!files.size) return listed;
  const page = folderPageFromRecords([...files].filter(([, f]) => !f.hasOld).map(([path]) => record(path)), dir);
  if (!page.ok) return listed;
  const have = new Set(listed.map((f) => f.path.replace(/\\/g, '/')));
  const more = page.folders.filter((f) => !have.has(f.path));
  return more.length ? [...listed, ...more] : listed;
}
