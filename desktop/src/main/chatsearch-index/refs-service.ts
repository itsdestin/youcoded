// Binds the pure readers to this device's folders. Electron IPC and the remote WebSocket both call these, so
// desktop and phone cannot drift.
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { chatsearchDir, metaPath } from './index-store';
import { asMetaFile, resolveShortIds } from './meta-reader';
import { readTranscriptSlice, isNativeSpecialist, SESSION_UUID_RE, type SliceCacheEntry } from './transcript-reader';
import { activeMeshUi } from '../mesh/active';
import { notHereYet } from '../../shared/chat-identity';
import { meshKindOf } from '../../shared/mesh-chat-kind';
import { COPY, previewSessionKey } from '../../shared/chatsearch-refs';
import type { ChatsearchMetaFile } from './index-format';
import { buildLocalProjectResolver } from '../conversations/service';
import { getManagedRoots } from '../sync-spaces/service';
import { ccProjectSlug, isAutomationSlug, nativeStoreSlug } from '../slug-encoding';
import { NativeHome } from '../native-home';
import { AGY_LANE_DIR } from '../agy/store';
import type {
  ChatsearchProvider, ChatsearchReadRequest, ChatsearchReadResponse, ResolvedConversation,
} from '../../shared/chatsearch-refs';

const CLAUDE_PROJECTS = () => path.join(os.homedir(), '.claude', 'projects');
const NATIVE_SESSIONS = () => path.join(new NativeHome().root, 'sessions');

// Process-wide: re-reading an unchanged slice is free. Bounded in readTranscriptSlice.
const sliceCache = new Map<string, SliceCacheEntry>();

const AGY_SESSIONS = () => path.join(new NativeHome().root, AGY_LANE_DIR);
// Each provider has exactly one root; nothing falls through to Claude's.
function rootFor(provider: ChatsearchProvider): string {
  switch (provider) {
    case 'native': return NATIVE_SESSIONS();
    case 'antigravity': return AGY_SESSIONS();
    case 'claude': return CLAUDE_PROJECTS();
  }
}
const transcriptPathForSlug = (provider: ChatsearchProvider, slug: string, id: string) => path.join(rootFor(provider), slug, `${id}.jsonl`);

function localTranscriptPath(provider: ChatsearchProvider, localPath: string, id: string): string {
  return transcriptPathForSlug(provider, provider === 'claude' ? ccProjectSlug(localPath) : nativeStoreSlug(localPath), id);
}

// A slug is one folder name. An unsafe one is ignored: the lookup by id still works.
const isSafeSlug = (s: unknown): s is string =>
  typeof s === 'string' && s.length > 0 && s.length <= 255 && s !== '.' && s !== '..' && !/[\\/\0]/.test(s);

const exists = (p: string) => fs.promises.access(p).then(() => true, () => false);

// The meta index is MBs of JSON: one parsed copy per file until mtime or size changes (another app instance can
// rewrite it).
const metaCache = new Map<string, { stamp: string; file: ChatsearchMetaFile | null }>();
const metaInFlight = new Map<string, Promise<ChatsearchMetaFile | null>>();

async function readMetaCached(dir: string, provider: ChatsearchProvider): Promise<ChatsearchMetaFile | null> {
  const p = metaPath(dir, provider);
  let st: fs.Stats;
  try { st = await fs.promises.stat(p); } catch { metaCache.delete(p); return null; }
  const stamp = `${st.mtimeMs}:${st.size}`;
  const slot = metaCache.get(p);
  if (slot && slot.stamp === stamp) return slot.file;
  const key = `${p}|${stamp}`;
  let pending = metaInFlight.get(key);
  if (!pending) {
    // Stamp taken BEFORE the read: a mid-read change is read again next call.
    pending = fs.promises.readFile(p, 'utf8')
      .then((text) => asMetaFile(JSON.parse(text)), () => null)
      .catch(() => null)
      .then((file) => { metaCache.set(p, { stamp, file }); return file; })
      .finally(() => metaInFlight.delete(key));
    metaInFlight.set(key, pending);
  }
  return pending;
}

// An index miss is not "no such conversation" (a fresh install has no index), so look for the file itself. `id`
// has already passed the reader's uuid check, so it cannot escape the root.
async function findLocalTranscript(provider: ChatsearchProvider, id: string): Promise<string | null> {
  const root = rootFor(provider);
  let slugs: string[];
  try { slugs = await fs.promises.readdir(root); } catch { return null; }
  // WHY skipped: an automation run's saved session is never a conversation (see isAutomationSlug).
  const hits = await Promise.all(slugs.filter((slug) => !isAutomationSlug(slug)).map(async (slug) => {
    const p = path.join(root, slug, `${id}.jsonl`);
    return (await exists(p)) ? p : null;
  }));
  return hits.find((p): p is string => !!p) ?? null;
}

export async function resolveConversations(shortIds: unknown): Promise<{ ok: true; results: ResolvedConversation[] } | { ok: false; error: string }> {
  // A larger list is a caller bug.
  if (!Array.isArray(shortIds) || shortIds.length > 100) return { ok: false, error: 'Expected up to 100 ids' };
  const resolveLocal = buildLocalProjectResolver();
  return {
    ok: true,
    results: await askTheMesh(await resolveShortIds(shortIds.map(String), {
      dir: chatsearchDir(os.homedir()),
      resolveLocal,
      // Async: a blocking stat per card froze main.
      transcriptExistsLocally: (p, local, id) => fs.promises.access(localTranscriptPath(p, local, id)).then(() => true, () => false),
      slugFor: (p, local) => (p === 'claude' ? ccProjectSlug(local) : nativeStoreSlug(local)),
    })),
  };
}

// A chat with no file here may still be wholly here: the Mesh says (the Resume list asks the same way, browse-rows.ts).
async function askTheMesh(results: ResolvedConversation[]): Promise<ResolvedConversation[]> {
  const ui = activeMeshUi();
  if (!ui) return results;
  return Promise.all(results.map(async (r) => {
    if (r.status !== 'ok' || !r.notSyncedYet) return r;
    const chat = ui.chatKeyFor(meshKindOf(r.provider), r.id);
    const fact = (await ui.chatFacts(chat).catch(() => null /* benign: trouble in the Mesh leaves the file's answer */))?.find((f) => f.chatId === chat);
    return fact ? { ...r, notSyncedYet: notHereYet(fact) } : r;
  }));
}

/**
 * The same page from the Mesh's stored copy, for a chat with no current file here (devices-ui.ts previewSource says which). Null = read the
 * file. WHY an older page without a `copy` is never taken over: its `before` is a byte of the file the first page came from.
 * A named `copy` never gives null: the file here is a different version of the chat, so it is that copy or an error.
 */
async function readFromMesh(req: ChatsearchReadRequest, hasFile: () => Promise<boolean>): Promise<ChatsearchReadResponse | null> {
  const ui = activeMeshUi();
  // (no reason given: the preview draws its general "unable to read" notice)
  const none: ChatsearchReadResponse | null = req.copy === undefined ? null : { ok: false, error: '' };
  if (!ui || (req.before !== undefined && req.copy === undefined) || !SESSION_UUID_RE.test(req.id)) return none;
  try {
    const filed = await hasFile();
    // WHY a failure falls back to the file when there is one: trouble in the Mesh must not take away a preview that works without it
    const source = await ui.previewSource(meshKindOf(req.provider), req.id, filed, req.copy, req.before !== undefined)
      .catch((error) => { if (filed && req.copy === undefined) return null; throw error; });
    if (!source) return none;
    if ('waiting' in source) return { ok: false, error: source.waiting === 'arriving' ? COPY.meshArriving : COPY.meshAway };
    // the same refusal a file gets: a specialist's transcript is not a conversation
    if (req.provider !== 'claude' && isNativeSpecialist((await ui.copyLines(source.version, 0, 1)).join(''))) return { ok: false, error: COPY.errNotAConversation };
    const { readStoredPage } = await import('../mesh/preview-page');
    const page = await readStoredPage(ui.copyLines, {
      version: source.version, lines: source.lines, sessionId: previewSessionKey(req.id),
      before: req.before === undefined ? null : Math.max(0, Math.floor(Number(req.before)) || 0),
      format: req.provider === 'claude' ? 'claude' : 'native',
      // (helpers' transcripts are not part of the stored copy: shown when they are here already)
      ...(req.provider === 'claude' && source.project ? { subagentsDir: path.join(CLAUDE_PROJECTS(), ccProjectSlug(source.project), req.id, 'subagents') } : {}),
    });
    return { ok: true, ...page };
  } catch (e: any) {
    return { ok: false, error: e?.message || String(e) };
  }
}

export async function readConversation(req: ChatsearchReadRequest): Promise<ChatsearchReadResponse> {
  if (!req || (req.provider !== 'claude' && req.provider !== 'native' && req.provider !== 'antigravity') || typeof req.id !== 'string') {
    return { ok: false, error: 'Bad request' };
  }
  const dir = chatsearchDir(os.homedir());
  // Resolved now: the space root is user-configurable.
  const personalRoot = getManagedRoots()?.personalRoot;
  const roots = [
    CLAUDE_PROJECTS(),
    NATIVE_SESSIONS(),
    AGY_SESSIONS(),
    ...(personalRoot ? [path.join(personalRoot, 'Conversations')] : []),
  ];
  // Fast path: a Resume row knows its folder. `id` is only used after the reader's uuid check (entryFor runs after).
  const hinted = isSafeSlug(req.projectSlug) ? transcriptPathForSlug(req.provider, req.projectSlug, req.id) : null;
  let hintFound: Promise<boolean> | null = null;
  const hintedFileExists = () => (hinted ? (hintFound ??= exists(hinted)) : Promise.resolve(false));
  // Built only when the index path is taken: it reads files.
  let resolveLocal: ReturnType<typeof buildLocalProjectResolver> | null = null;
  const entryOf = async (p: ChatsearchProvider, id: string) => (await readMetaCached(dir, p))?.conversations[id];
  const stored = await readFromMesh(req, async () => (await hintedFileExists()) || !!(await findLocalTranscript(req.provider, req.id)));
  if (stored) return stored;
  return readTranscriptSlice(
    {
      provider: req.provider,
      id: req.id,
      ...(req.before !== undefined ? { before: Number(req.before) } : {}),
    },
    {
      entryFor: async (p, id) => {
        if (await hintedFileExists()) return { transcriptPath: hinted!, tombstone: false };
        const e = await entryOf(p, id);
        if (e) return { transcriptPath: e.transcriptPath, tombstone: !!e.tombstone };
        // Not indexed. No tombstone: only the index records that.
        const local = await findLocalTranscript(p, id);
        return local ? { transcriptPath: local, tombstone: false } : null;
      },
      localPathFor: async (p, id) => {
        if (await hintedFileExists()) return hinted;
        const e = await entryOf(p, id);
        if (!e) return null;
        resolveLocal ??= buildLocalProjectResolver();
        const local = await resolveLocal({ projectName: e.projectName, originalPath: e.originalPath });
        return local ? localTranscriptPath(p, local, id) : null;
      },
      roots,
      cache: sliceCache,
    },
  );
}
