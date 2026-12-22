// App-side reader of the meta index: resolves the short id PREFIXES the CLI prints into conversations.
// It never touches a transcript.
import fs from 'node:fs';
import { metaPath } from './index-store';
import type { ChatsearchMetaEntry, ChatsearchMetaFile } from './index-format';
import type { ResolvedConversation, ChatsearchProvider } from '../../shared/chatsearch-refs';

const PROVIDERS: ChatsearchProvider[] = ['claude', 'native', 'antigravity'];
// Hex and dashes only: anything else must never be used to search a directory.
const QUERY_RE = /^[0-9a-f-]{4,36}$/;

/** Shared shape check: refs-service keeps a cached async reader of the same file. */
export function asMetaFile(parsed: unknown): ChatsearchMetaFile | null {
  const p = parsed as ChatsearchMetaFile;
  return p && typeof p === 'object' && p.conversations && typeof p.conversations === 'object' ? p : null;
}

export function readMetaFile(dir: string, provider: string): ChatsearchMetaFile | null {
  try {
    return asMetaFile(JSON.parse(fs.readFileSync(metaPath(dir, provider), 'utf8')));
  } catch {
    // No index yet, or unreadable: every query reports "unknown".
    return null;
  }
}

export interface ResolveDeps {
  dir: string;
  /** buildLocalProjectResolver() from the conversations service, bound per call. */
  resolveLocal: (rec: { projectName: string; originalPath: string }) => string | null | Promise<string | null>;
  /** Is the transcript materialized on THIS device under the local root? */
  transcriptExistsLocally: (provider: ChatsearchProvider, localPath: string, id: string) => boolean | Promise<boolean>;
  /** ccProjectSlug for claude, nativeStoreSlug for native. */
  slugFor: (provider: ChatsearchProvider, localPath: string) => string;
}

export async function resolveShortIds(queries: string[], deps: ResolveDeps): Promise<ResolvedConversation[]> {
  const all: Array<{ provider: ChatsearchProvider; entry: ChatsearchMetaEntry }> = [];
  for (const provider of PROVIDERS) {
    const file = readMetaFile(deps.dir, provider);
    if (!file) continue;
    // The map key covers a missing id, which would otherwise match every prefix.
    for (const [id, entry] of Object.entries(file.conversations)) {
      all.push({ provider, entry: { ...entry, id: String(entry.id || id) } });
    }
  }
  // Results stay in query order.
  return Promise.all(queries.map(async (q): Promise<ResolvedConversation> => {
    if (!QUERY_RE.test(q)) return { status: 'unknown', query: q };
    // Same rule as the CLI: an exact id wins, else a prefix must be unique.
    const exact = all.filter((c) => c.entry.id === q);
    const hits = exact.length ? exact : all.filter((c) => c.entry.id.startsWith(q));
    if (hits.length === 0) return { status: 'unknown', query: q };
    if (hits.length > 1) return { status: 'ambiguous', query: q, candidates: hits.map((h) => h.entry.id).sort() };
    const { provider, entry } = hits[0];
    const localPath = await deps.resolveLocal({ projectName: entry.projectName, originalPath: entry.originalPath });
    const here = localPath ? await deps.transcriptExistsLocally(provider, localPath, entry.id) : false;
    return {
      status: 'ok',
      id: entry.id,
      provider,
      title: entry.title || '',
      projectName: entry.projectName || '',
      originalPath: entry.originalPath || '',
      lastActive: entry.lastActive || '',
      createdAt: entry.createdAt || '',
      tags: Array.isArray(entry.tags) ? entry.tags : [],
      complete: !!entry.complete,
      tombstone: !!entry.tombstone,
      projectSlug: localPath ? deps.slugFor(provider, localPath) : '',
      projectPath: localPath ?? '',
      // Two distinct blocked states, as in the Resume Browser.
      missingProject: !localPath,
      notSyncedYet: !!localPath && !here,
    };
  }));
}
