// Pure filter / group / sort helpers for the Resume Browser.

// Structurally compatible with ResumeBrowser.tsx's types.
export type FlagName = 'priority' | 'complete';

export interface PastSessionLike {
  sessionId: string;
  name: string;
  projectSlug: string;
  projectPath: string;
  lastModified: number;
  size: number;
  flags?: Partial<Record<FlagName, boolean>>;
  tags?: string[];      // applied custom-tag ids
  note?: string;
}

export interface FilterState {
  search: string;
  showComplete: boolean;
  stickyComplete: Set<string>;
  selectedProjects: Set<string>;
  selectedTagIds: Set<string>;          // custom-tag ids
  tagLabelById: Record<string, string>; // id → label, for search
}

// Show complete, sticky, project, tags, then search (name, path, note, tag labels).
export function applyFilters<T extends PastSessionLike>(sessions: T[], state: FilterState): T[] {
  const completeFiltered = state.showComplete
    ? sessions
    : sessions.filter((s) => !s.flags?.complete || state.stickyComplete.has(s.sessionId));

  const projectFiltered = state.selectedProjects.size === 0
    ? completeFiltered
    : completeFiltered.filter((s) => state.selectedProjects.has(s.projectPath));

  const tagFiltered = state.selectedTagIds.size === 0
    ? projectFiltered
    : projectFiltered.filter((s) => (s.tags ?? []).some((id) => state.selectedTagIds.has(id)));

  if (!state.search.trim()) return tagFiltered;
  const q = state.search.toLowerCase();
  return tagFiltered.filter((s) => {
    if (s.name.toLowerCase().includes(q)) return true;
    if (s.projectPath.toLowerCase().includes(q)) return true;
    if ((s.note ?? '').toLowerCase().includes(q)) return true;
    // Applied tag labels.
    return (s.tags ?? []).some((id) => (state.tagLabelById[id] ?? '').toLowerCase().includes(q));
  });
}

// Priority pinned first, then lastModified. Does not mutate.
export function sortSessions<T extends PastSessionLike>(
  sessions: T[],
  sortDir: 'asc' | 'desc',
): T[] {
  return [...sessions].sort((a, b) => {
    const ap = a.flags?.priority ? 0 : 1;
    const bp = b.flags?.priority ? 0 : 1;
    if (ap !== bp) return ap - bp;
    return sortDir === 'desc' ? b.lastModified - a.lastModified : a.lastModified - b.lastModified;
  });
}

// Group by projectPath, ordered by each group's newest (desc) or oldest (asc) entry.
// Keys are sorted before insertion because Map keeps insertion order.
export function groupSessions<T extends PastSessionLike>(
  sessions: T[],
  sortDir: 'asc' | 'desc',
): Map<string, T[]> {
  const buckets = new Map<string, T[]>();
  for (const s of sessions) {
    const list = buckets.get(s.projectPath);
    if (list) list.push(s);
    else buckets.set(s.projectPath, [s]);
  }

  const anchor = (arr: T[]): number => {
    let value = arr[0].lastModified;
    for (const s of arr) {
      if (sortDir === 'desc' ? s.lastModified > value : s.lastModified < value) value = s.lastModified;
    }
    return value;
  };

  const orderedKeys = [...buckets.keys()].sort((ka, kb) => {
    const va = anchor(buckets.get(ka)!);
    const vb = anchor(buckets.get(kb)!);
    return sortDir === 'desc' ? vb - va : va - vb;
  });

  const out = new Map<string, T[]>();
  for (const k of orderedKeys) {
    out.set(k, sortSessions(buckets.get(k)!, sortDir));
  }
  return out;
}

// pickLabel: none picked → category; one → its name; more → category and count.
export function pickLabel(category: string, pickedNames: string[]): { text: string; count?: number } {
  if (pickedNames.length === 0) return { text: category };
  if (pickedNames.length === 1) return { text: pickedNames[0] };
  return { text: category, count: pickedNames.length };
}

// Distinct projects with counts, most recently used first. Label = last path segment.
export function getAvailableProjects<T extends PastSessionLike>(
  sessions: T[],
): Array<{ path: string; label: string; count: number }> {
  // count and newest lastModified per project.
  const stats = new Map<string, { count: number; recent: number }>();
  for (const s of sessions) {
    const prior = stats.get(s.projectPath);
    if (prior) {
      prior.count += 1;
      if (s.lastModified > prior.recent) prior.recent = s.lastModified;
    } else {
      stats.set(s.projectPath, { count: 1, recent: s.lastModified });
    }
  }
  const result = [...stats.entries()].map(([path, { count, recent }]) => ({
    path,
    label: lastSegment(path),
    count,
    recent,
  }));
  // Most recent first.
  result.sort((a, b) => b.recent - a.recent);
  // Drop the internal 'recent' field.
  return result.map(({ path, label, count }) => ({ path, label, count }));
}

function lastSegment(path: string): string {
  const normalized = path.replace(/\\/g, '/');
  const parts = normalized.split('/');
  const last = parts[parts.length - 1];
  return last || path;
}
