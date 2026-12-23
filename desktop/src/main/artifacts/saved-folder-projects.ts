// Turns the SAVED FOLDERS list into Project View projects, independent of Claude Code's layout. Reuses a central-index
// entry matched by canonical path; otherwise a synthetic one whose id is that path. Pure; the IPC shell does the
// reads.
import { CentralIndexProject } from '../../shared/artifacts/types';
import { canonicalize } from '../../shared/artifacts/canonicalize';

export interface SavedFolderInput {
  path: string;
  nickname?: string;
  addedAt?: number;
  exists?: boolean;
  description?: string | null;
}

function basename(p: string): string {
  const cleaned = p.replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || cleaned;
}

export function buildSavedFolderProjects(
  savedFolders: SavedFolderInput[],
  indexProjects: CentralIndexProject[],
): CentralIndexProject[] {
  const byCanonPath = new Map<string, CentralIndexProject>();
  for (const p of indexProjects) byCanonPath.set(canonicalize(p.path, null), p);

  const seen = new Set<string>();
  const out: CentralIndexProject[] = [];
  for (const f of savedFolders) {
    const canon = canonicalize(f.path, null);
    if (seen.has(canon)) continue; // two saved folders that canonicalize equal
    seen.add(canon);

    const indexed = byCanonPath.get(canon);
    if (indexed) {
      // The saved folder is the truth for nickname and description.
      out.push({ ...indexed, name: f.nickname?.trim() || indexed.name, description: f.description?.trim() || null });
    } else {
      out.push({
        id: canon,                 // synth id = canonical path (LIST_PROJECT path-fallback)
        name: f.nickname?.trim() || basename(f.path),
        description: f.description?.trim() || null,
        path: canon,
        lastIndexed: '',
        lastSession: null,
        contentTypes: [],
        stats: { artifactCount: 0 },
      });
    }
  }
  return out;
}
