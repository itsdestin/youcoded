import fs from 'fs';
import path from 'path';
import os from 'os';
import { PastSession, SessionFlagName } from '../shared/types';
import { isPlaceholderModelId } from '../shared/model-ids';
// nativeStoreSlug is the FROZEN rule for native rows, deliberately NOT ccProjectSlug.
import { ccProjectSlug, nativeStoreSlug, CC_SLUG_MAX, isAutomationSlug } from './slug-encoding';
import { AGY_LANE_DIR, type AgyStoreEntry } from './agy/store';
import type { NativeSessionListEntry } from './harness/session-store';
import { r1CwdForDir } from './transcript-cwd';
import { perfMark } from './perf-marks';
import { createScanCache, type ScanCache } from './scan-cache';
import { mapLimit } from './map-limit';
import { shareInFlight } from './share-in-flight';
import { withoutWebChips } from '../shared/untrusted';

// Numbers each Resume scan so overlapping scans' perf marks can be paired.
let browseScanSeq = 0;

const CLAUDE_DIR = path.join(os.homedir(), '.claude');
const PROJECTS_DIR = path.join(CLAUDE_DIR, 'projects');
const TOPICS_DIR = path.join(CLAUDE_DIR, 'topics');
const CONVERSATION_INDEX_PATH = path.join(CLAUDE_DIR, 'conversation-index.json');
// Mirrors NativeHome.sessionFilePath(). Captured at module load, so tests reset modules.
const NATIVE_SESSIONS_DIR = path.join(os.homedir(), '.youcoded', 'sessions');

// Not existsSync: it blocks the main thread.
const exists = (p: string) => fs.promises.access(p).then(() => true, () => false);

/** A native transcript's path on this device. */
function nativeJsonlPath(cwd: string, sessionId: string): string {
  return path.join(NATIVE_SESSIONS_DIR, nativeStoreSlug(cwd), `${sessionId}.jsonl`);
}

/** The same probe for an Antigravity chat: its own lane (agy/store.ts), a sibling of native's `sessions/`. */
function agyJsonlPath(cwd: string, sessionId: string): string {
  return path.join(os.homedir(), '.youcoded', AGY_LANE_DIR, nativeStoreSlug(cwd), `${sessionId}.jsonl`);
}

/** Flags and topics from conversation-index.json. The index is FROZEN (read-only), kept for rows that
 *  predate the Conversation Store, which wins over it. */
async function readIndexMeta(): Promise<{
  flags: Record<string, Record<string, boolean>>;
  topics: Record<string, string>;
}> {
  const flags: Record<string, Record<string, boolean>> = {};
  const topics: Record<string, string> = {};
  try {
    const raw = await fs.promises.readFile(CONVERSATION_INDEX_PATH, 'utf8');
    const index = JSON.parse(raw);
    for (const [sid, entry] of Object.entries<any>(index?.sessions || {})) {
      if (!entry) continue;
      const on: Record<string, boolean> = {};
      for (const [name, state] of Object.entries<any>(entry.flags || {})) {
        if (state?.value) on[name] = true;
      }
      // v1 legacy — tolerated on read until old devices are upgraded.
      if (!on.complete && entry.complete) on.complete = true;
      if (Object.keys(on).length > 0) flags[sid] = on;
      if (typeof entry.topic === 'string' && entry.topic.trim()) {
        topics[sid] = entry.topic.trim();
      }
    }
  } catch { /* index missing/corrupt — no flags or topic fallback available */ }
  return { flags, topics };
}

// `tag:<id>` flags become tags[]; unknown flags are ignored.
export function extractStoreMeta(rec: { flags: Record<string, { value: boolean }>; note?: string }): {
  flags: Partial<Record<SessionFlagName, boolean>>;
  tags: string[];
  note?: string;
} {
  const flags: Partial<Record<SessionFlagName, boolean>> = {};
  const tags: string[] = [];
  for (const [k, v] of Object.entries(rec.flags || {})) {
    if (!v?.value) continue;
    if (k === 'complete' || k === 'priority') flags[k] = true;
    else if (k.startsWith('tag:')) tags.push(k.slice(4));
  }
  return { flags, tags, ...(rec.note ? { note: rec.note } : {}) };
}

// Security: the one guard for any path built from a client-supplied session id.
export const SAFE_ID_RE = /^[a-zA-Z0-9_-]+$/;

/** Retry an async operation up to `attempts` times with a short delay between tries.
 *  `finalCode` is an error code that is an answer, not a fault, so it is not retried. */
async function withRetry<T>(fn: () => Promise<T>, finalCode?: string, attempts: number = 3, delayMs: number = 100): Promise<T> {
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      if (i === attempts - 1 || (finalCode && (err as NodeJS.ErrnoException)?.code === finalCode)) throw err;
      await new Promise(r => setTimeout(r, delayMs * (i + 1)));
    }
  }
  throw new Error('unreachable');
}

// Slug to path, strongest evidence first: the cwd recorded in the transcripts (the only option above
// CC_SLUG_MAX), then forwardResolveSlug, then walkSlugParts.
// The recorded-cwd answer can mean reading every transcript in full, so it is cached until the slug
// folder's mtime changes. The filesystem fallbacks always run live.
type R1Answer = { cwd: string | null };
let r1Answers: ScanCache<R1Answer> = createScanCache(path.join(os.homedir(), '.youcoded', 'cache', 'slug-r1.json'), 1);
async function r1CwdForSlug(slug: string): Promise<string | null> {
  const dir = path.join(PROJECTS_DIR, slug);
  const st = await fs.promises.stat(dir).catch(() => null);
  if (!st) return r1CwdForDir(dir);
  const key = { size: 0, mtimeMs: st.mtimeMs };
  const hit = await r1Answers.get(slug, key);
  if (hit) return hit.cwd;
  const cwd = await r1CwdForDir(dir);
  r1Answers.set(slug, key, { cwd });
  return cwd;
}

async function resolveSlugToPath(slug: string): Promise<string> {
  const recorded = await r1CwdForSlug(slug);
  if (recorded) return recorded;

  const forward = await forwardResolveSlug(slug);
  if (forward) return forward;

  let root: string;
  let parts: string[];

  if (/^[A-Z]--/.test(slug)) {
    // Windows: C--Users-alice-project → root=C:\, parts=[Users, alice, project]
    root = slug[0] + ':\\';
    parts = slug.slice(3).split('-').filter(Boolean);
  } else {
    // Unix: -home-user-project → root=/, parts=[home, user, project]
    root = '/';
    parts = slug.slice(1).split('-').filter(Boolean);
  }

  if (parts.length === 0) return root;
  return await walkSlugParts(root, parts);
}

/**
 * Resolves slug segments, trying the LONGEST existing folder first: a hyphen may be part of a name,
 * and shortest-first descends into a shorter sibling, resuming in $HOME.
 */
export async function walkSlugParts(base: string, parts: string[]): Promise<string> {
  for (let len = parts.length; len >= 1; len--) {
    const segment = parts.slice(0, len).join('-');
    const candidate = path.join(base, segment);
    const st = await fs.promises.stat(candidate).catch(() => null);
    const isDir = !!st && st.isDirectory();
    if (isDir) {
      return len === parts.length ? candidate : walkSlugParts(candidate, parts.slice(len));
    }
  }
  // Nothing at this level exists on disk — best-guess naive join (unchanged).
  return path.join(base, parts.join('-'));
}

/** Slugs real child folders forward and matches (this recovers ',', '&', ' '), longest first with
 *  backtracking. Null on a capped slug: it carries no more path information. */
export async function forwardResolveSlug(
  slug: string,
  rootsOverride?: { posixRoot?: string; winRoot?: string },
): Promise<string | null> {
  if (slug.length > CC_SLUG_MAX && slug[CC_SLUG_MAX] === '-') return null; // capped — decline
  let base: string; let rest: string;
  if (/^[A-Z]--/.test(slug)) {
    base = rootsOverride?.winRoot ?? (slug[0] + ':\\');
    rest = slug.slice(3);
  } else if (slug.startsWith('-')) {
    base = rootsOverride?.posixRoot ?? '/';
    rest = slug.slice(1);
  } else return null;
  const found = await walkForward(base, rest);
  if (!found) return null;
  // The whole candidate must re-slug to the whole slug (case-blind for Windows).
  return ccProjectSlug(found).toLowerCase() === slug.toLowerCase() ? found : null;
}

async function walkForward(dir: string, rest: string): Promise<string | null> {
  if (rest === '') return dir;
  let entries: fs.Dirent[] = [];
  try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return null; }
  const candidates = entries
    .filter(e => e.isDirectory())
    .map(e => ({ name: e.name, enc: e.name.replace(/[^a-zA-Z0-9]/g, '-') }))
    .filter(c => c.enc.length > 0 && (rest === c.enc || rest.startsWith(c.enc + '-')))
    .sort((a, b) => b.enc.length - a.enc.length);   // longest-first, then backtrack
  for (const c of candidates) {
    const remaining = rest === c.enc ? '' : rest.slice(c.enc.length + 1);
    const hit = await walkForward(path.join(dir, c.name), remaining);
    if (hit) return hit;
  }
  return null;
}

/** Topic files are pruned and never sync, so fall back to the conversation index. */
async function readTopic(sessionId: string, indexTopics: Record<string, string>, topicFiles: Set<string> | null): Promise<string> {
  try {
    // Most chats have no topic file: the folder listing says so without a failed read each.
    if (!topicFiles || topicFiles.has(`topic-${sessionId}`)) {
      const content = (await fs.promises.readFile(path.join(TOPICS_DIR, `topic-${sessionId}`), 'utf8')).trim();
      // 'Untitled' is a placeholder too: as a name it would block both fallbacks.
      if (content && content !== 'New Session' && content !== 'Untitled') return content;
    }
  } catch { /* topic file pruned or never written — fall through to the index */ }
  const indexed = indexTopics[sessionId];
  if (indexed && indexed !== 'New Session' && indexed !== 'Untitled') return indexed;
  return 'Untitled';
}

// Bounded reads so a 100MB transcript doesn't blow up the browse call.
const HEAD_CHUNK_BYTES = 256 * 1024;
const TAIL_CHUNK_BYTES = 64 * 1024;
const FALLBACK_TITLE_MAX = 48;

export interface SessionTranscriptMeta {
  /** Title derived from the first real user prompt, or null. */
  fallbackTitle: string | null;
  /** Timestamp (ms) of the last parseable transcript line, or null. */
  lastTimestampMs: number | null;
  /**
   * The last REAL model in the tail chunk (placeholders skipped), or null; the only source of a Claude
   * Code conversation's lastUsedModel. The chunk is deliberately not grown: rarely helps, 4x the IO.
   */
  lastModelId: string | null;
  /** The last `gitBranch` in the tail, or null (native and very old transcripts). */
  gitBranch: string | null;
}

/** Collapse whitespace and trim a derived title to a word boundary. */
function cleanTitle(text: string): string | null {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (!collapsed) return null;
  if (collapsed.length <= FALLBACK_TITLE_MAX) return collapsed;
  const cut = collapsed.slice(0, FALLBACK_TITLE_MAX);
  const lastSpace = cut.lastIndexOf(' ');
  // Cut at a word boundary only if that leaves more than 20 chars.
  return (lastSpace > 20 ? cut.slice(0, lastSpace) : cut) + '…';
}

/**
 * Display metadata from the transcript itself: topic files miss chat-only sessions, and sync restores
 * clobber mtimes. CC-coupled to the JSONL line shape (docs/cc-dependencies.md).
 */
export async function readSessionTranscriptMeta(jsonlPath: string, wantTitle: boolean): Promise<SessionTranscriptMeta> {
  let fh: fs.promises.FileHandle | null = null;
  try {
    fh = await fs.promises.open(jsonlPath, 'r');
    const { size } = await fh.stat();

    // --- Tail: last parseable line's timestamp, and the last model used ---
    let lastTimestampMs: number | null = null;
    let lastModelId: string | null = null;
    let gitBranch: string | null = null;
    const tailLen = Math.min(TAIL_CHUNK_BYTES, size);
    if (tailLen > 0) {
      const tailBuf = Buffer.alloc(tailLen);
      await fh.read(tailBuf, 0, tailLen, size - tailLen);
      // The first line is usually partial; unparseable lines are skipped.
      const tailLines = tailBuf.toString('utf8').split('\n');
      // Scan until all are found: the last line is usually a tool result, without a model.
      for (let i = tailLines.length - 1; i >= 0; i--) {
        if (lastTimestampMs !== null && lastModelId !== null && gitBranch !== null) break;
        const line = tailLines[i];
        if (!line.trim() || line.includes('\x00')) continue;
        let parsed: any;
        try { parsed = JSON.parse(line); } catch { continue; } // partial/corrupt
        if (lastTimestampMs === null) {
          const ts = Date.parse(parsed.timestamp);
          if (!Number.isNaN(ts)) lastTimestampMs = ts;
        }
        // CC-coupled (docs/cc-dependencies.md). Empty = no git.
        if (gitBranch === null && typeof parsed.gitBranch === 'string' && parsed.gitBranch && parsed.gitBranch.length <= 200) {
          gitBranch = parsed.gitBranch;
        }
        // CC stamps `<synthetic>` on lines it generated (limit and login notices), usually the
        // last ones: skip placeholders, or settle for null (no chip).
        if (lastModelId === null && parsed.type === 'assistant'
            && typeof parsed.message?.model === 'string'
            && !isPlaceholderModelId(parsed.message.model)) {
          lastModelId = parsed.message.model;
        }
      }
    }

    // --- Head: first real user prompt → fallback title ---
    let fallbackTitle: string | null = null;
    if (wantTitle) {
      const headLen = Math.min(HEAD_CHUNK_BYTES, size);
      const headBuf = Buffer.alloc(headLen);
      await fh.read(headBuf, 0, headLen, 0);
      for (const line of headBuf.toString('utf8').split('\n')) {
        if (!line.trim() || line.includes('\x00')) continue;
        let parsed: any;
        try { parsed = JSON.parse(line); } catch { continue; }
        // A real conversational prompt: user-type, has promptId, not meta.
        if (parsed.type !== 'user' || parsed.isMeta || !parsed.promptId || !parsed.message) continue;
        const c = parsed.message.content;
        const text = typeof c === 'string'
          ? c
          : Array.isArray(c)
            ? c.filter((b: any) => b.type === 'text').map((b: any) => b.text).join(' ')
            : '';
        // Skip injected wrappers. Deliberately lossy: a real prompt starting with '<' is skipped too.
        if (!text.trim() || text.trim().startsWith('<')) continue;
        fallbackTitle = cleanTitle(withoutWebChips(text));
        if (fallbackTitle) break;
      }
    }

    return { fallbackTitle, lastTimestampMs, lastModelId, gitBranch };
  } catch {
    return { fallbackTitle: null, lastTimestampMs: null, lastModelId: null, gitBranch: null };
  } finally {
    try { await fh?.close(); } catch {}
  }
}

// Transcript reads cached by size+mtime; titles, flags and the store overlay are read fresh.
// The entry holds the PROMISE so two scans started together share one read. A failed read (all
// nulls) is never kept, or a transient EBUSY would pin "Untitled".
type MetaEntry = { size: number; mtimeMs: number; wantTitle: boolean; meta: Promise<SessionTranscriptMeta> };
const metaCache = new Map<string, MetaEntry>();

// A disk layer (scan-cache.ts) so the first Resume open after launch does not re-read everything.
// Only real transcripts under ~/.claude/projects.
type DiskMeta = { wantTitle: boolean; meta: SessionTranscriptMeta };
let diskMeta: ScanCache<DiskMeta> = createScanCache(path.join(os.homedir(), '.youcoded', 'cache', 'transcript-meta.json'), 2);
const isRealTranscript = (p: string) => p.startsWith(PROJECTS_DIR + path.sep);
const failedMeta = (m: SessionTranscriptMeta) => m.fallbackTitle === null && m.lastTimestampMs === null && m.lastModelId === null && m.gitBranch === null;

async function readMetaThroughDisk(jsonlPath: string, stat: { size: number; mtimeMs: number }, wantTitle: boolean): Promise<SessionTranscriptMeta> {
  const d = await diskMeta.get(jsonlPath, stat);
  if (d && (d.wantTitle || !wantTitle)) return d.meta;
  const meta = await readSessionTranscriptMeta(jsonlPath, wantTitle);
  if (!failedMeta(meta)) diskMeta.set(jsonlPath, stat, { wantTitle, meta });
  return meta;
}

export function readSessionTranscriptMetaCached(
  jsonlPath: string, stat: { size: number; mtimeMs: number }, wantTitle: boolean,
): Promise<SessionTranscriptMeta> {
  const hit = metaCache.get(jsonlPath);
  // A title-less entry cannot answer a title request; the reverse is fine.
  if (hit && hit.size === stat.size && hit.mtimeMs === stat.mtimeMs && (hit.wantTitle || !wantTitle)) return hit.meta;
  const entry: MetaEntry = {
    size: stat.size, mtimeMs: stat.mtimeMs, wantTitle,
    meta: isRealTranscript(jsonlPath) ? readMetaThroughDisk(jsonlPath, stat, wantTitle) : readSessionTranscriptMeta(jsonlPath, wantTitle),
  };
  metaCache.set(jsonlPath, entry);
  void entry.meta.then((m) => {
    const failed = failedMeta(m);
    // Only drop OUR entry — a newer read may have replaced it meanwhile.
    if (failed && metaCache.get(jsonlPath) === entry) metaCache.delete(jsonlPath);
  });
  return entry.meta;
}

function pruneTranscriptMetaCache(seen: Set<string>) {
  for (const k of metaCache.keys()) if (!seen.has(k)) metaCache.delete(k);
  diskMeta.prune(seen);
}

export function __clearTranscriptMetaCacheForTests() {
  metaCache.clear();
  r1Answers = createScanCache(path.join(os.homedir(), '.youcoded', 'cache', 'slug-r1.json'), 1);
  diskMeta = createScanCache(path.join(os.homedir(), '.youcoded', 'cache', 'transcript-meta.json'), 2);
}

/** The folder name Claude Code files a chat under when it ran in the talk-only scratch folder: never a project the
 *  person made, so no list may show it as one. */
export const isTalkOnlyScratchSlug = (slug: string): boolean => /-talk-only-shared$/.test(slug);

/**
 * Past sessions, most recent first, excluding live ones. `nativeEntries` comes from NativeSessionHost
 * (the source of truth for native sessions) and gets the same store overlay as CC rows.
 */
export function listPastSessions(
  activeSessionIds?: Set<string>,
  nativeEntries?: (NativeSessionListEntry & { provider: 'native' })[],
  // Injectable only for tests.
  projectsDir: string = PROJECTS_DIR,
  // From AgyStore.list(), so they list even with no store record yet.
  agyEntries?: AgyStoreEntry[],
): Promise<PastSession[]> {
  const run = () => scanPastSessions(activeSessionIds, nativeEntries, projectsDir, agyEntries);
  if (activeSessionIds || nativeEntries || agyEntries || projectsDir !== PROJECTS_DIR) return run();
  // WHY: opening Projects asks twice at the same moment (chat counts, then one project's chats). One scan answers
  // both, so callers must not change the rows.
  return shareWholeScan('', run);
}
const shareWholeScan = shareInFlight<PastSession[]>();

async function scanPastSessions(
  activeSessionIds: Set<string> | undefined,
  nativeEntries: (NativeSessionListEntry & { provider: 'native' })[] | undefined,
  projectsDir: string,
  agyEntries: AgyStoreEntry[] | undefined,
): Promise<PastSession[]> {
  // Perf marks split the transcript scan from the store pass.
  const scanId = ++browseScanSeq;
  perfMark('bg:browse:start', { scanId });
  let slugs: string[];
  try {
    const entries = await withRetry(() => fs.promises.readdir(projectsDir), 'ENOENT'); // a new user has none
    const statResults = await Promise.all(
      entries.map(async (f) => {
        try {
          const stat = await withRetry(() => fs.promises.stat(path.join(projectsDir, f)));
          return stat.isDirectory() ? f : null;
        } catch { return null; }
      })
    );
    // WHY isAutomationSlug: a Claude automation's saved session lives here too, and must never be listed as a chat.
    slugs = statResults.filter((s): s is string => s !== null && !isAutomationSlug(s));
  } catch (err) {
    // A missing projects dir is NORMAL (new device, iPhone): not logged, and the store union below
    // still lists synced conversations.
    if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') console.warn('[session-browser] Failed to read projects directory:', err);
    slugs = [];
  }

  const indexMeta = await readIndexMeta();
  // null = the folder could not be listed for some other reason, so each file is tried as before.
  const topicFiles = await fs.promises.readdir(TOPICS_DIR).then(
    (names) => new Set(names),
    (err) => ((err as NodeJS.ErrnoException)?.code === 'ENOENT' ? new Set<string>() : null),
  );

  const allSessions: PastSession[] = [];
  // For pruning the meta cache.
  const seenPaths = new Set<string>();

  for (const slug of slugs) {
    const slugDir = path.join(projectsDir, slug);
    let files: string[];
    try {
      files = (await withRetry(() => fs.promises.readdir(slugDir))).filter((f) => f.endsWith('.jsonl'));
    } catch (err) {
      console.warn(`[session-browser] Failed to read slug dir ${slug} after retries:`, err);
      continue;
    }

    // Once per directory, never per file: it may read every transcript in full (N×N).
    const projectPath = await resolveSlugToPath(slug);

    const sessionPromises = files.map(async (file) => {
      const sessionId = file.replace('.jsonl', '');
      if (activeSessionIds?.has(sessionId)) return null;

      try {
        const stat = await withRetry(() => fs.promises.stat(path.join(slugDir, file)));
        if (stat.size < 500) return null;
        const topicName = await readTopic(sessionId, indexMeta.topics, topicFiles);

        // Content timestamp beats mtime, which sync restores clobber.
        const full = path.join(slugDir, file);
        seenPaths.add(full);
        const meta = await readSessionTranscriptMetaCached(full, stat, topicName === 'Untitled');
        const name = topicName !== 'Untitled'
          ? topicName
          : (meta.fallbackTitle ?? 'Untitled');

        // Drop unknown legacy flags; empty becomes undefined ({} is truthy).
        const rawFlags = indexMeta.flags[sessionId];
        const filtered = rawFlags
          ? Object.fromEntries(Object.entries(rawFlags).filter(([k]) => k === 'complete' || k === 'priority'))
          : undefined;
        const joinedFlags = filtered && Object.keys(filtered).length ? filtered : undefined;
        return {
          sessionId,
          name,
          ...(topicName === 'Untitled' && meta.fallbackTitle ? { nameIsFallback: true as const } : {}),
          projectSlug: slug,
          projectPath,
          lastModified: meta.lastTimestampMs ?? stat.mtimeMs,
          size: stat.size,
          ...(meta.gitBranch ? { branch: meta.gitBranch } : {}),
          ...(joinedFlags ? { flags: joinedFlags } : {}),
          // Model chip. 'claude-code' must never match the native catalog in ModelPicker's resume
          // prefill. A store record below overrides this.
          ...(meta.lastModelId
            ? { lastUsedModel: { modelId: meta.lastModelId, providerType: 'claude-code', providerLabel: 'Claude Code' } }
            : {}),
        } as PastSession;
      } catch {
        console.warn(`[session-browser] Failed to stat ${slug}/${file} after retries`);
        return null;
      }
    });

    const results = await Promise.all(sessionPromises);
    allSessions.push(...results.filter((s): s is PastSession => s !== null));
  }

  // A test scan of a temp tree must not prune the real cache.
  if (projectsDir === PROJECTS_DIR) { pruneTranscriptMetaCache(seenPaths); r1Answers.prune(new Set(slugs)); }
  perfMark('bg:browse:transcripts-done', { scanId, transcripts: seenPaths.size });

  // A transcript can also be linked into the home slug: keep the project entry, for the right cwd.
  const deduped = new Map<string, PastSession>();
  for (const s of allSessions) {
    const existing = deduped.get(s.sessionId);
    // WHY the scratch file never beats a real one (live run 2026-12-10): a chat continued without its project once left a copy of its transcript under the talk-only scratch folder's slug
    // ("...-talk-only-shared"), which is LONGER than the real slug, so the length rule below picked it and the chat showed twice (once as "shared"). A real project's file always wins; the scratch copy stays only when it is the only one.
    const better = !existing
      || (isTalkOnlyScratchSlug(existing.projectSlug) !== isTalkOnlyScratchSlug(s.projectSlug)
        ? isTalkOnlyScratchSlug(existing.projectSlug)
        : s.projectSlug.length > existing.projectSlug.length);
    if (better) deduped.set(s.sessionId, s);
  }

  // Native rows join BEFORE the store union so it enriches them too. Live ones are excluded:
  // resuming would open a second writer on the transcript.
  for (const entry of nativeEntries ?? []) {
    if (activeSessionIds?.has(entry.sessionId)) continue;
    deduped.set(entry.sessionId, {
      sessionId: entry.sessionId,
      name: entry.title ?? 'Untitled',
      projectSlug: entry.slug,
      projectPath: entry.cwd,
      lastModified: entry.mtimeMs,
      size: entry.sizeBytes,
      provider: 'native',
      ...(entry.titleIsOpening ? { nameIsFallback: true as const } : {}),
      // Raw header id, for the preset label only.
      harnessId: entry.harnessId,
    });
  }

  for (const entry of agyEntries ?? []) {
    if (activeSessionIds?.has(entry.sessionId)) continue;
    deduped.set(entry.sessionId, {
      sessionId: entry.sessionId,
      name: entry.title ?? 'Untitled',
      projectSlug: path.basename(path.dirname(entry.path)),
      projectPath: entry.cwd,
      lastModified: entry.mtimeMs,
      size: entry.sizeBytes,
      provider: 'antigravity',
      // WHY always: a title in the file is Antigravity's or the app's, never one a person typed, and a copied file keeps an old one
      nameIsFallback: true,
    });
  }

  const result = Array.from(deduped.values());

  // Store union. Store rows win on display metadata; local rows win on slug/path, which resume
  // needs. A store record with no local transcript becomes a new, non-resumable row
  // (missingProject or notSyncedYet). Mutating a `deduped` value mutates `result`.
  try {
    const { getConversationStore, buildLocalProjectResolver } = await import('./conversations/service');
    const store = getConversationStore();
    if (store) {
      const records = [...await store.list('claude'), ...await store.list('native'), ...await store.list('antigravity')];
      // Same resolution as the materialize sweep. Another device's originalPath does not exist here:
      // resuming into it falls back to $HOME and a blank session.
      const resolveLocal = buildLocalProjectResolver();
      // Native and Antigravity each have their own folder and slug rule.
      const transcriptAt = (rec: (typeof records)[number], cwd: string): string => {
        switch (rec.provider) {
          case 'antigravity': return agyJsonlPath(cwd, rec.id);
          case 'native': return nativeJsonlPath(cwd, rec.id);
          default: return path.join(PROJECTS_DIR, ccProjectSlug(cwd), `${rec.id}.jsonl`); // Claude Code's records
        }
      };
      // WHY: an awaited access() per record was a third of a warm scan. Most transcripts were listed above, so those
      // answer from memory; the rest are asked many at a time.
      const listed = new Set(seenPaths);
      for (const e of nativeEntries ?? []) listed.add(path.join(NATIVE_SESSIONS_DIR, e.slug, `${e.sessionId}.jsonl`));
      for (const e of agyEntries ?? []) listed.add(e.path);
      const isHere = (p: string) => (listed.has(p) ? true : exists(p));
      const places = await mapLimit(records, 32, async (rec) => {
        // Live sessions excluded: resume would start a second writer.
        if (activeSessionIds?.has(rec.id)) return null;
        // Antigravity chats are never copied, so without the file it can never open. Ask the file:
        // Project View calls this without the local list.
        if (rec.provider === 'antigravity' && !deduped.has(rec.id) && !await isHere(transcriptAt(rec, rec.originalPath))) return null;
        const localPath = await resolveLocal(rec);
        return { localPath, transcriptHere: localPath ? await isHere(transcriptAt(rec, localPath)) : false };
      });
      for (const [i, rec] of records.entries()) {
        const place = places[i];
        if (!place) continue;
        const { localPath, transcriptHere } = place;
        const isNative = rec.provider === 'native';
        const isAgy = rec.provider === 'antigravity';
        const laneSlug = (cwd: string) => (isNative || isAgy ? nativeStoreSlug(cwd) : ccProjectSlug(cwd));
        const legacy = deduped.get(rec.id);
        const { flags, tags, note } = extractStoreMeta(rec);
        if (legacy) {
          // The store title wins, unless it is the placeholder 'Untitled'.
          legacy.name = rec.title && rec.title !== 'Untitled' ? rec.title : legacy.name;
          legacy.lastModified = Math.max(legacy.lastModified, Date.parse(rec.lastActive) || 0);
          if (Object.keys(flags).length) legacy.flags = flags;
          if (tags.length) legacy.tags = tags;
          if (note) legacy.note = note;
          legacy.device = rec.device || undefined;
          const createdMs = Date.parse(rec.createdAt);
          if (Number.isFinite(createdMs)) legacy.created = createdMs;
          legacy.provider = rec.provider;
          if (rec.lastUsedModel) legacy.lastUsedModel = rec.lastUsedModel;
          // Prefer the store's project resolution (exact name) over the slug walk, only when that
          // folder holds this transcript.
          // A row whose only file is in the talk-only scratch folder still names the real project, never "shared".
          if (isTalkOnlyScratchSlug(legacy.projectSlug)) {
            legacy.projectPath = localPath ?? rec.originalPath ?? legacy.projectPath;
            if (!localPath) legacy.missingProject = true;
          }
          if (localPath && transcriptHere) {
            legacy.projectPath = localPath;
            legacy.projectSlug = laneSlug(localPath);
          }
        } else {
          // WHY: a flag or name written for a chat this device never held (one it only watched) leaves a record naming no folder and no transcript. Listing it hides the chat's real row on another device.
          if (!transcriptHere && !rec.originalPath && !rec.transcriptRef) continue;
          // Store-only: resume needs both the folder and the transcript here.
          result.push({
            sessionId: rec.id,
            name: rec.title || 'Untitled',
            projectSlug: localPath ? laneSlug(localPath) : '',
            projectPath: localPath ?? rec.originalPath,
            lastModified: Date.parse(rec.lastActive) || 0,
            size: 0,
            ...(Object.keys(flags).length ? { flags } : {}),
            ...(tags.length ? { tags } : {}),
            ...(note ? { note } : {}),
            device: rec.device || undefined,
            ...(Number.isFinite(Date.parse(rec.createdAt)) ? { created: Date.parse(rec.createdAt) } : {}),
            provider: rec.provider,
            ...(rec.lastUsedModel ? { lastUsedModel: rec.lastUsedModel } : {}),
            ...(localPath ? {} : { missingProject: true }),
            ...(localPath && !transcriptHere ? { notSyncedYet: true } : {}),
          });
        }
      }
    }
  // benign: the store is optional here.
  } catch { /* store unavailable — the legacy list stands alone */ }

  // A local transcript does not prove its folder is still there (moved, renamed, deleted), and Resume would then start in the home folder
  // where the conversation cannot be found. One check per distinct folder.
  const folderHere = new Map<string, Promise<boolean>>();
  await Promise.all(result.map(async (s) => {
    if (s.missingProject || !s.projectPath) return;
    let here = folderHere.get(s.projectPath);
    if (!here) folderHere.set(s.projectPath, here = exists(s.projectPath));
    if (!(await here)) { s.missingProject = true; s.folderGone = true; }
  }));

  result.sort((a, b) => b.lastModified - a.lastModified);
  perfMark('bg:browse:done', { scanId, rows: result.length });
  return result;
}
