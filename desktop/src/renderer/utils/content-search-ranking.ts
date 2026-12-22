// One list for Files search: filename matches first, content hits below, without files already listed by name.
export interface RankableHit {
  path: string;   // project-relative, forward slashes
  line: number;
  text: string;
}

export function dedupeContentHits(hits: RankableHit[], nameMatchedPaths: Set<string>): RankableHit[] {
  return hits.filter((h) => !nameMatchedPaths.has(h.path));
}

/** Fewer than the IPC's 200, so rows do not drown the cards. */
export const MAX_CONTENT_ROWS = 60;

export interface HitGroup {
  path: string;
  hits: RankableHit[];
}

/** Group by file (a map: rg's workers interleave files). */
export function groupContentHits(hits: RankableHit[]): HitGroup[] {
  const byPath = new Map<string, HitGroup>();
  for (const hit of hits) {
    let group = byPath.get(hit.path);
    if (!group) {
      group = { path: hit.path, hits: [] };
      byPath.set(hit.path, group);
    }
    group.hits.push(hit);
  }
  // Most matches first; stable.
  return [...byPath.values()].sort((a, b) => b.hits.length - a.hits.length);
}

/** Cap by WHOLE groups; only the first is ever clipped. */
export function capGroups(groups: HitGroup[], maxRows: number): { groups: HitGroup[]; shownRows: number; capped: boolean } {
  const out: HitGroup[] = [];
  let rows = 0;
  for (const group of groups) {
    if (out.length === 0 && group.hits.length > maxRows) {
      out.push({ path: group.path, hits: group.hits.slice(0, maxRows) });
      rows = maxRows;
      break;
    }
    if (rows + group.hits.length > maxRows) break;
    out.push(group);
    rows += group.hits.length;
  }
  return { groups: out, shownRows: rows, capped: out.length < groups.length || groups.some((g, i) => i === 0 && out[0] && out[0].hits.length < g.hits.length) };
}
