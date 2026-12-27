// One PAGE of a past conversation for the preview pane. Keyed by id: the renderer never names a path.
// It uses readTranscriptPage, the SAME reader as a resumed chat, so a preview looks like the resumed conversation.
// Bounded: a page is read off the END of the file; "Older" is the page ending where this one began.
import fs from 'node:fs';
import path from 'node:path';
import type { ChatsearchProvider, ChatsearchReadRequest, ChatsearchReadResponse } from '../../shared/chatsearch-refs';
import { COPY, previewSessionKey } from '../../shared/chatsearch-refs';
import { readTranscriptPage } from '../transcript-page';

export const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NUL = String.fromCharCode(0);
/** Enough for a native header line or Claude Code's first message line. */
const HEAD_BYTES = 64 * 1024;
const CACHE_MAX = 16;

/** The first line of `head` that parses, or null. */
function firstParsedLine(head: string, want: (v: any) => boolean): any {
  for (const l of head.split('\n')) {
    if (!l.trim() || l.includes(NUL)) continue;
    try {
      const v = JSON.parse(l);
      if (want(v)) return v;
    } catch { /* a line cut by the head window */ }
  }
  return null;
}

/** A specialist's transcript, spawned by a conversation: nobody talked to it. */
export function isNativeSpecialist(head: string): boolean {
  const h = firstParsedLine(head, () => true);
  return !!h && typeof h === 'object' && (h.sessionKind === 'specialist' || !!h.parentSessionId);
}

/** A subagent's transcript: its first message line is a sidechain. */
function isClaudeSidechain(head: string): boolean {
  const m = firstParsedLine(head, (v) => !!v && !!v.uuid && (v.type === 'user' || v.type === 'assistant'));
  return !!m && m.isSidechain === true;
}

/** realpath (catches a symlink pointing out) and require it under a root; the trailing separator stops
 *  `root-evil/`. Null = refuse. */
export async function containedTranscriptPath(candidate: string, roots: string[]): Promise<string | null> {
  let real: string;
  try { real = await fs.promises.realpath(candidate); } catch { return null; }
  for (const root of roots) {
    let realRoot: string;
    try { realRoot = await fs.promises.realpath(root); } catch { continue; }
    if (real.startsWith(realRoot + path.sep)) return real;
  }
  return null;
}

const isSubagentPath = (p: string) => p.split(/[\\/]/).includes('subagents');

async function readHead(file: string, size: number): Promise<string> {
  const fh = await fs.promises.open(file, 'r');
  try {
    const buf = Buffer.alloc(Math.min(HEAD_BYTES, size));
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    return buf.toString('utf8', 0, bytesRead);
  } finally {
    await fh.close();
  }
}

export type SliceCacheEntry = Extract<ChatsearchReadResponse, { ok: true }>;

type Entry = { transcriptPath: string; tombstone: boolean };
type MaybeAsync<T> = T | Promise<T>;

export interface ReadDeps {
  entryFor: (provider: ChatsearchProvider, id: string) => MaybeAsync<Entry | null>;
  localPathFor: (provider: ChatsearchProvider, id: string) => MaybeAsync<string | null>;
  /** Legal roots, resolved at call time — the space root is user-configurable. */
  roots: string[];
  /** Keyed by real path + mtime + size + page end. */
  cache: Map<string, SliceCacheEntry>;
}

export async function readTranscriptSlice(req: ChatsearchReadRequest, deps: ReadDeps): Promise<ChatsearchReadResponse> {
  if (!SESSION_UUID_RE.test(req.id)) return { ok: false, error: COPY.errNotAnId };
  const entry = await deps.entryFor(req.provider, req.id);
  if (!entry) return { ok: false, error: COPY.errNotIndexed };
  if (entry.tombstone) return { ok: false, error: COPY.previewTombstone };
  // Local first (current), then the mirror the index recorded.
  const candidates = [await deps.localPathFor(req.provider, req.id), entry.transcriptPath].filter((p): p is string => !!p);
  let chosen: string | null = null;
  for (const c of candidates) {
    if (isSubagentPath(c)) return { ok: false, error: COPY.errNotAConversation };
    const contained = await containedTranscriptPath(c, deps.roots);
    if (contained) { chosen = contained; break; }
    // A path that EXISTS outside every root is a refusal, not "not found".
    if (await fs.promises.access(c).then(() => true, () => false)) return { ok: false, error: COPY.errOutsideRoots };
  }
  if (!chosen) {
    try { await fs.promises.stat(entry.transcriptPath); } catch (e: any) { return { ok: false, error: e?.message || String(e) }; }
    return { ok: false, error: COPY.errOutsideRoots };
  }
  let st: fs.Stats;
  try { st = await fs.promises.stat(chosen); } catch (e: any) { return { ok: false, error: e?.message || String(e) }; }

  const before = req.before === undefined ? null : Math.max(0, Math.floor(Number(req.before)) || 0);
  const key = `${chosen}|${st.mtimeMs}:${st.size}|${before ?? 'end'}`;
  const hit = deps.cache.get(key);
  if (hit) return hit;

  try {
    const head = await readHead(chosen, st.size);
    // An Antigravity chat has no child sessions.
    if (req.provider === 'native' ? isNativeSpecialist(head) : req.provider === 'claude' ? isClaudeSidechain(head) : false) {
      return { ok: false, error: COPY.errNotAConversation };
    }
    // endOffset 0 must not fall through to "read from the end".
    const page = before === 0
      ? { events: [], cursor: null, hasMore: false }
      : await readTranscriptPage({
        jsonlPath: chosen,
        sessionId: previewSessionKey(req.id),
        endOffset: before,
        // Antigravity lane files use native's line format.
        format: req.provider === 'claude' ? 'claude' : 'native',
        // Helper transcripts sit beside the conversation, in <id>/subagents.
        ...(req.provider === 'claude' ? { subagentsDir: path.join(path.dirname(chosen), req.id, 'subagents') } : {}),
      });
    const result: SliceCacheEntry = { ok: true, ...page };
    // A page that would not open is not remembered, so asking again reads the file.
    if (!page.unresolved) {
      if (deps.cache.size >= CACHE_MAX) deps.cache.delete(deps.cache.keys().next().value as string);
      deps.cache.set(key, result);
    }
    return result;
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}
