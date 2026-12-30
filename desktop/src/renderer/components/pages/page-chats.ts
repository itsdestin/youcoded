// What a page with an APPROVED `chats` line may do: list chats, open one after a real click,
// and (access `full`) set tags, note and marks. It never sees what was said. Kept apart from
// PageHost as plain testable functions; every request field is checked again here. Uses the
// Resume list's calls, so a paired phone behaves the same.
import type { PageChat, PageChatScope, PageChatsAnswer, PageConnectionStatus, PageDocument } from '../../../shared/pages-types';
import { PAGE_CHATS_REFUSED } from '../../../shared/pages-types';
import type { PastSession } from '../../../shared/types';
import type { TagRecord } from '../../../shared/tags';
import { rowForChat } from '../../../shared/chat-identity';

type ChatsLine = Extract<PageConnectionStatus, { kind: 'chats' }>;

/** Read from the LOADED document each time, never a copy the page's script could have posted. */
function approvedChatsLine(page: PageDocument | null): ChatsLine | null {
  const c = page?.connections?.find((x): x is ChatsLine => x.kind === 'chats' && x.approved);
  return c ?? null;
}

/**
 * The work is async: a page swapped, closed or re-scoped meanwhile must not be answered from
 * the old yes.
 */
function sameGrant(a: ChatsLine, page: PageDocument | null): boolean {
  const b = approvedChatsLine(page);
  return !!b && b.access === a.access && JSON.stringify(b.scope) === JSON.stringify(a.scope);
}

function projectName(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop() || p;
}

function inScope(scope: PageChatScope, row: PastSession, tagIds: ReadonlySet<string>): boolean {
  if ('all' in scope) return true;
  if ('projects' in scope) {
    const path = row.projectPath;
    if (!path) return false;
    return scope.projects.includes(projectName(path)) || scope.projects.includes(path);
  }
  // By id or name; chats carry the id.
  return (row.tags ?? []).some((id) => tagIds.has(id));
}

function scopeTagIds(scope: PageChatScope, tags: readonly TagRecord[]): Set<string> {
  if (!('tag' in scope)) return new Set();
  const want = scope.tag.trim().toLowerCase();
  return new Set(tags.filter((t) => t.id === scope.tag || t.label.trim().toLowerCase() === want).map((t) => t.id));
}

function toChat(row: PastSession, tagsById: ReadonlyMap<string, TagRecord>): PageChat {
  const iso = (ms: number | undefined) => (typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null);
  return {
    id: row.sessionId,
    name: row.name,
    lastActive: iso(row.lastModified) ?? new Date(0).toISOString(),
    created: iso(row.created),
    tags: (row.tags ?? []).flatMap((id) => { const t = tagsById.get(id); return t ? [{ id: t.id, name: t.label, color: t.color }] : []; }),
    note: row.note ?? '',
    project: row.projectPath ? { name: projectName(row.projectPath), path: row.projectPath } : null,
    // The Resume card's wording: model id without its date.
    model: row.lastUsedModel?.modelId ? row.lastUsedModel.modelId.replace(/-\d{8}$/, '') : null,
    pinned: row.flags?.priority === true,
    complete: row.flags?.complete === true,
    branch: row.branch ?? null,
    open: row.open === true,
  };
}

// A page may ask on every keystroke and each read scans every conversation, so calls within
// CACHE_MS share one read; a change drops it.
const CACHE_MS = 3000;
let cache: { at: number; read: Promise<{ rows: PastSession[]; tags: TagRecord[] | null } | null> } | null = null;

function claude(): any { return (window as unknown as { claude?: any }).claude; }

async function readAll(): Promise<{ rows: PastSession[]; tags: TagRecord[] | null } | null> {
  const api = claude();
  if (typeof api?.session?.browse !== 'function') return null;
  try {
    const [rows, tags] = await Promise.all([
      api.session.browse({ includeOpen: true }),
      // An unreadable tag registry is not an empty one.
      Promise.resolve(api.tags?.list?.() ?? []).catch(() => null),
    ]);
    if (!Array.isArray(rows)) return null;
    // `tags: null` = unreadable.
    return { rows: rows as PastSession[], tags: Array.isArray(tags) ? (tags as TagRecord[]) : null };
  } catch { return null; }
}

function loadAll() {
  const now = Date.now();
  if (!cache || now - cache.at > CACHE_MS) {
    const mine = { at: now, read: readAll() };
    cache = mine;
    void mine.read.then((r) => { if (r === null && cache === mine) cache = null; });
  }
  return cache.read;
}

export function resetPageChatsCache(): void { cache = null; }

type Parsed =
  | { op: 'list' }
  | { op: 'resume'; chat: string }
  | { op: 'setTag'; chat: string; tag: string; on: boolean }
  | { op: 'setNote'; chat: string; text: string }
  | { op: 'setMark'; chat: string; mark: 'pinned' | 'complete'; on: boolean };

const MAX_NOTE = 8000; // same limit as session:set-note

function parse(raw: unknown): Parsed | null {
  const r = raw as Record<string, unknown> | null;
  if (!r || typeof r !== 'object') return null;
  const chat = typeof r.chat === 'string' && r.chat && r.chat.length <= 200 ? r.chat : null;
  switch (r.op) {
    case 'list': return { op: 'list' };
    case 'resume': return chat ? { op: 'resume', chat } : null;
    case 'setTag': return chat && typeof r.tag === 'string' && r.tag.trim() && r.tag.length <= 200 && typeof r.on === 'boolean' ? { op: 'setTag', chat, tag: r.tag, on: r.on } : null;
    case 'setNote': return chat && typeof r.text === 'string' ? { op: 'setNote', chat, text: r.text } : null;
    case 'setMark': return chat && (r.mark === 'pinned' || r.mark === 'complete') && typeof r.on === 'boolean' ? { op: 'setMark', chat, mark: r.mark, on: r.on } : null;
    default: return null;
  }
}

export interface PageChatsContext {
  /** Read again after every wait. */
  page: () => PageDocument | null;
  /** Window activation AND the frame holds focus. */
  clicked: () => boolean;
}

/** Always resolves. */
export async function answerPageChats(raw: unknown, ctx: PageChatsContext): Promise<PageChatsAnswer<{ chats?: PageChat[] }>> {
  const line = approvedChatsLine(ctx.page());
  if (!line) return { ok: false, reason: PAGE_CHATS_REFUSED.notAllowed };
  const req = parse(raw);
  if (!req) return { ok: false, reason: PAGE_CHATS_REFUSED.badRequest };
  // Judged before any wait: activation lasts only seconds.
  if (req.op === 'resume' && !ctx.clicked()) return { ok: false, reason: PAGE_CHATS_REFUSED.noClick };
  const changes = req.op === 'setTag' || req.op === 'setNote' || req.op === 'setMark';
  if (changes && line.access !== 'full') return { ok: false, reason: PAGE_CHATS_REFUSED.notAllowedToChange };
  if (req.op === 'setNote' && req.text.length > MAX_NOTE) return { ok: false, reason: PAGE_CHATS_REFUSED.noteTooLong };

  const all = await loadAll();
  if (!all) return { ok: false, reason: PAGE_CHATS_REFUSED.unavailable };
  if (!sameGrant(line, ctx.page())) return { ok: false, reason: PAGE_CHATS_REFUSED.closed };

  if (all.tags === null && (req.op === 'setTag' || 'tag' in line.scope)) return { ok: false, reason: PAGE_CHATS_REFUSED.unavailable };
  const tagList = all.tags ?? [];
  const tagsById = new Map(tagList.map((t) => [t.id, t]));
  const scopeIds = scopeTagIds(line.scope, tagList);
  const visible = all.rows.filter((r) => inScope(line.scope, r, scopeIds));
  if (req.op === 'list') return { ok: true, chats: visible.map((r) => toChat(r, tagsById)) };

  // Below, only a chat this page may see.
  const row = rowForChat(visible, req.chat);
  if (!row) return { ok: false, reason: PAGE_CHATS_REFUSED.outOfScope };

  if (req.op === 'resume') {
    // The Resume list disables these too.
    if (row.missingProject || row.notSyncedYet || !row.projectSlug || !row.projectPath) return { ok: false, reason: PAGE_CHATS_REFUSED.cannotResume };
    // App.tsx resumes it, or switches to it if open.
    window.dispatchEvent(new CustomEvent('youcoded:resume-session', { detail: {
      claudeSessionId: row.sessionId, projectSlug: row.projectSlug, projectPath: row.projectPath, provider: row.provider,
    } }));
    return { ok: true };
  }

  const session = claude()?.session;
  let res: { ok?: boolean; error?: string } | undefined;
  try {
    if (req.op === 'setTag') {
      const want = req.tag.trim().toLowerCase();
      const tag = tagList.find((t) => t.id === req.tag || t.label.trim().toLowerCase() === want);
      if (!tag) return { ok: false, reason: PAGE_CHATS_REFUSED.unknownTag };
      res = await session.setTag(row.sessionId, tag.id, req.on);
    } else if (req.op === 'setNote') {
      res = await session.setNote(row.sessionId, req.text);
    } else {
      // A page's "pinned" is the Priority mark.
      res = await session.setFlag(row.sessionId, req.mark === 'pinned' ? 'priority' : 'complete', req.on);
    }
  } catch (e) {
    return { ok: false, reason: e instanceof Error && e.message ? e.message : 'The change could not be saved.' };
  } finally {
    resetPageChatsCache();
  }
  return res?.ok === false ? { ok: false, reason: typeof res.error === 'string' && res.error ? res.error : 'The change could not be saved.' } : { ok: true };
}
