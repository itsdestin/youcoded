// Which project a chat's recorded folder is, as the device that ran it there said: folder string -> { shared project id, place inside it }.
// WHY: a chat file names its folder by the path on the device that wrote it. That path means nothing on another computer (another user name, Windows or macOS), so the chat's
// summary entry also names the project by the id every device shares, and each device finds its own folder for that id (project-ids.ts resolve).
// Filled from every summary entry ever read, never emptied: a chat moved twice still carries its first folder.
import path from 'path';

export interface ProjectRef { id: string; rel: string }

export class ProjectRefs {
  private readonly byDir = new Map<string, Map<string, ProjectRef>>();
  add(dir: string, id: string, rel: string): void {
    let at = this.byDir.get(dir); if (!at) this.byDir.set(dir, at = new Map());
    at.set(`${id}/${rel}`, { id, rel });
  }
  of(dir: string): ProjectRef[] { return [...(this.byDir.get(dir)?.values() ?? [])]; }
  has(dir: string, id: string, rel: string): boolean { return !!this.byDir.get(dir)?.has(`${id}/${rel}`); }
}

/** Where `dir` lies inside `root` ('' = the root itself, '/'-separated on every system), or null. */
export function placeInside(root: string, dir: string): string | null {
  const r = path.relative(root, path.resolve(dir));
  if (r === '') return path.isAbsolute(dir) ? '' : null;
  return !path.isAbsolute(dir) || r === '..' || r.startsWith(`..${path.sep}`) || path.isAbsolute(r) ? null : r.split(path.sep).join('/');
}
