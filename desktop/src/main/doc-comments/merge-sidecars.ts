// Two devices changed one comments file (.youcoded/comments/<file>.json): one file that keeps what both did. Pure; the Mesh's
// project merge calls it. The answer does not depend on which side is "ours", so two devices that merge agree.
import type { CommentReply, CommentsSidecarFile, PersistedComment, ResolveEvent } from '../../shared/doc-comments-types';

function read(raw: string | null): Map<string, PersistedComment> | null {
  if (raw === null) return new Map();
  try {
    const f = JSON.parse(raw) as CommentsSidecarFile;
    if (f?.version !== 1 || !Array.isArray(f.comments)) return null;
    return new Map(f.comments.map((c) => [c.id, c]));
  } catch { return null; /* benign: the caller keeps both files instead */ }
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
/** One side's change wins over no change; of two different changes, the same one is picked on every device. */
function pick<T>(base: T | undefined, a: T, b: T): T {
  if (same(a, b) || same(b, base)) return a;
  if (same(a, base)) return b;
  return JSON.stringify(a) > JSON.stringify(b) ? a : b;
}

const sameReply = (a: CommentReply, b: CommentReply): boolean => a.createdAt === b.createdAt && a.text === b.text && same(a.author, b.author);

function mergeReplies(id: string, base: CommentReply[], a: CommentReply[], b: CommentReply[]): CommentReply[] {
  const has = (list: CommentReply[], r: CommentReply): boolean => list.some((x) => sameReply(x, r));
  // kept: said on either side, unless it was there before and one side took it away
  const all = [...a, ...b.filter((r) => !has(a, r))].filter((r) => !has(base, r) || (has(a, r) && has(b, r)));
  all.sort((x, y) => x.createdAt - y.createdAt || (x.text < y.text ? -1 : 1));
  // two devices can both have written "-r2": the later one takes the next free number
  const taken = new Set<string>();
  let top = Math.max(0, ...all.map((r) => Number.parseInt(r.id.slice(`${id}-r`.length), 10) || 0));
  return all.map((r) => {
    const next = taken.has(r.id) ? { ...r, id: `${id}-r${++top}` } : r;
    taken.add(next.id);
    return next;
  });
}

function mergeOne(base: PersistedComment | undefined, a: PersistedComment, b: PersistedComment): PersistedComment {
  const history: ResolveEvent[] = [...a.history ?? [], ...(b.history ?? []).filter((e) => !(a.history ?? []).some((x) => same(x, e)))].sort((x, y) => x.at - y.at || (x.action < y.action ? -1 : 1));
  const merged: PersistedComment = {
    ...pick(base, a, b),
    text: pick(base?.text, a.text, b.text),
    selector: pick(base?.selector, a.selector, b.selector),
    path: pick(base?.path, a.path, b.path),
    replies: mergeReplies(a.id, base?.replies ?? [], a.replies ?? [], b.replies ?? []),
    history,
    // the latest resolve or reopen says how it stands
    resolved: history.length > 0 ? history[history.length - 1].action === 'resolved' : pick(base?.resolved, a.resolved, b.resolved),
  };
  return merged;
}

/** null = one of the three cannot be read; keep both files as any clash does. */
export function mergeCommentSidecars(base: string | null, ours: string, theirs: string): string | null {
  const was = read(base) ?? new Map<string, PersistedComment>(); const a = read(ours); const b = read(theirs);
  if (!a || !b) return null;
  const out: PersistedComment[] = [];
  for (const id of new Set([...a.keys(), ...b.keys()])) {
    const x = a.get(id); const y = b.get(id); const before = was.get(id);
    if (x && y) out.push(mergeOne(before, x, y));
    // gone on one side: it stays gone only if the other left it as it was
    else { const left = (x ?? y)!; if (!before || !same(before, left)) out.push(left); }
  }
  out.sort((x, y) => x.createdAt - y.createdAt || (x.id < y.id ? -1 : 1));
  return JSON.stringify({ version: 1, comments: out });
}
