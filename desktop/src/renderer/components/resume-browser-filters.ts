import { findWord } from '../../shared/word-match';
import { contentQueryTerms, type ContentHit, type PartialContentHit } from '../../shared/content-search-types';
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
  selectedTagIds: Set<string>;          // custom-tag ids, and PINNED_FILTER
  tagLabelById: Record<string, string>; // id → label, for search
  /** Conversations whose messages contain the search, by id. */
  contentHits?: ReadonlyMap<string, unknown>;
}

/** The Tags menu's "Pinned" row. Pinning is a flag, not a tag, so it has a reserved id. */
export const PINNED_FILTER = 'flag:priority';

/** Does the search match what the list already holds: name, folder, note or tag labels? */
function matchesDetails(s: PastSessionLike, search: string, tagLabelById: Record<string, string>): boolean {
  const q = search.toLowerCase();
  const says = (text: string) => !!findWord(text, q);
  if (says(s.name)) return true;
  // A folder path is typed in pieces, so any part of it counts.
  if (s.projectPath.toLowerCase().includes(q)) return true;
  if (says(s.note ?? '')) return true;
  // Applied tag labels.
  if ((s.tags ?? []).some((id) => says(tagLabelById[id] ?? ''))) return true;
  // Or every word, in any order, across those.
  const terms = contentQueryTerms(search)?.terms ?? [];
  return terms.length > 1 && terms.every(detailsSay(s, tagLabelById));
}

/** Is this one word in the title, folder name, note or a tag label? */
function detailsSay(s: PastSessionLike, tagLabelById: Record<string, string>): (term: string) => boolean {
  const texts = [s.name, lastSegment(s.projectPath), s.note ?? '', ...(s.tags ?? []).map((id) => tagLabelById[id] ?? '')];
  return (term) => texts.some((t) => !!findWord(t, term));
}

/** The content hits, plus chats whose messages hold the words their title, folder, note and tags do not. */
export function withCrossMatches(
  sessions: readonly PastSessionLike[],
  search: string,
  tagLabelById: Record<string, string>,
  hits: ReadonlyMap<string, ContentHit>,
  partials: readonly PartialContentHit[],
): ReadonlyMap<string, ContentHit> {
  const terms = contentQueryTerms(search)?.terms ?? [];
  if (terms.length < 2 || partials.length === 0) return hits;
  const byId = new Map(sessions.map((s) => [s.sessionId, s]));
  const all = new Map(hits);
  for (const p of partials) {
    const s = byId.get(p.id);
    if (!s) continue;
    const inDetails = detailsSay(s, tagLabelById);
    if (terms.every((t) => p.found.includes(t) || inDetails(t))) all.set(p.id, p);
  }
  return all;
}

// Show complete, sticky, project, tags, then search (name, path, note, tag labels, or a content hit).
export function applyFilters<T extends PastSessionLike>(sessions: T[], state: FilterState): T[] {
  const completeFiltered = state.showComplete
    ? sessions
    : sessions.filter((s) => !s.flags?.complete || state.stickyComplete.has(s.sessionId));

  const projectFiltered = state.selectedProjects.size === 0
    ? completeFiltered
    : completeFiltered.filter((s) => state.selectedProjects.has(s.projectPath));

  const picked = state.selectedTagIds;
  const tagFiltered = picked.size === 0
    ? projectFiltered
    : projectFiltered.filter((s) => (picked.has(PINNED_FILTER) && !!s.flags?.priority) || (s.tags ?? []).some((id) => picked.has(id)));

  if (!state.search.trim()) return tagFiltered;
  return tagFiltered.filter((s) => matchesDetails(s, state.search, state.tagLabelById) || !!state.contentHits?.has(s.sessionId));
}

/**
 * Search results in two groups. `details` (name, folder, note, tag) show at once in the usual order. `inside` (only
 * the messages match) arrive later, so they go underneath and never push a row already under the pointer; best
 * match first, then the usual order.
 */
export function splitSearchResults<T extends PastSessionLike>(
  filtered: T[],
  sortDir: 'asc' | 'desc',
  search: string,
  tagLabelById: Record<string, string>,
  contentHits: ReadonlyMap<string, { tier: number; partial?: boolean; reply?: boolean }>,
): { details: T[]; inside: T[] } {
  const rank = (id: string) => { const hit = contentHits.get(id); return hit ? hit.tier + (hit.partial ? 10 : 0) + (hit.reply ? 100 : 0) : 999; };
  const sorted = sortSessions(filtered, sortDir);
  const details = sorted.filter((s) => matchesDetails(s, search, tagLabelById));
  const inside = sorted
    .filter((s) => !matchesDetails(s, search, tagLabelById))
    .sort((a, b) => rank(a.sessionId) - rank(b.sessionId));
  return { details, inside };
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
