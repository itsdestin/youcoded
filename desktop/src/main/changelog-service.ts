// changelog-service.ts — fetches + caches CHANGELOG.md for the UpdatePanel.
// Cache file: $HOME/.claude/.changelog-cache.json (Electron's app.getPath('home') returns ~/).
// Cache is keyed on the running app version — invalidates automatically on update install.

import * as fs from 'fs';
import * as path from 'path';
import * as https from 'https';
import { app } from 'electron';
import { parseChangelog, ChangelogEntry } from './changelog-parser';

const CHANGELOG_URL = 'https://raw.githubusercontent.com/itsdestin/youcoded/master/CHANGELOG.md';
const FETCH_TIMEOUT_MS = 10000;

export interface ChangelogResult {
  markdown: string | null;
  entries: ChangelogEntry[];
  fromCache: boolean;
  error?: boolean;
}

interface CacheFile {
  markdown: string;
  entries: ChangelogEntry[];
  fetched_at: string;
  app_version_at_fetch: string;
}

function cachePath(): string {
  // ~/.claude/.changelog-cache.json — Electron's app.getPath('home') returns ~/.
  // Test suite stubs app.getPath('home') with a temp dir.
  return path.join(app.getPath('home'), '.claude', '.changelog-cache.json');
}

function readCache(): CacheFile | null {
  try {
    const raw = fs.readFileSync(cachePath(), 'utf8');
    return JSON.parse(raw) as CacheFile;
  } catch {
    return null;
  }
}

function writeCache(data: CacheFile): void {
  // Atomic write: dump to a .tmp sibling then rename so a crash mid-write can't
  // leave a half-written JSON file that readCache would fail to parse.
  try {
    const finalPath = cachePath();
    const dir = path.dirname(finalPath);
    fs.mkdirSync(dir, { recursive: true });
    // pid-suffixed temp name: two processes sharing ~/.claude must not race the same .tmp
    const tmp = `${finalPath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, finalPath);
  } catch (err) {
    // Best-effort — a failed cache write shouldn't fail the whole operation,
    // but surface a diagnostic so silent disk failures are debuggable.
    console.warn('[changelog-service] cache write failed:', err);
  }
}

// Bounded redirect depth: protects against redirect loops. 5 hops is well above any real-world chain.
function fetchRemote(url: string, redirectsLeft = 5): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'YouCoded' }, timeout: FETCH_TIMEOUT_MS }, (res: any) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
        // WHY: 303/307/308 are redirects too; before, they fell through and cached an empty body.
        if (redirectsLeft <= 0) { reject(new Error('Too many redirects')); return; }
        const redirect = res.headers?.location;
        if (!redirect) { reject(new Error('Redirect without location')); return; }
        fetchRemote(redirect, redirectsLeft - 1).then(resolve, reject);
        return;
      }
      if (res.statusCode && res.statusCode >= 400) {
        reject(new Error(`HTTP ${res.statusCode}`));
        return;
      }
      // WHY: decoding each chunk separately garbles characters (em dash, emoji) split
      // across chunks; collect raw bytes and decode once at the end.
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); });
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.on('error', (err: Error) => reject(err));
    req.on('timeout', () => { req.destroy(); reject(new Error('Timeout')); });
  });
}

export async function getChangelog(opts: { forceRefresh: boolean }): Promise<ChangelogResult> {
  const cached = readCache();
  const currentVersion = app.getVersion();
  const cacheIsValid = cached && cached.app_version_at_fetch === currentVersion;

  if (!opts.forceRefresh && cacheIsValid && cached) {
    return { markdown: cached.markdown, entries: cached.entries, fromCache: true };
  }

  try {
    const markdown = await fetchRemote(CHANGELOG_URL);
    const entries = parseChangelog(markdown);
    const toCache: CacheFile = {
      markdown,
      entries,
      fetched_at: new Date().toISOString(),
      app_version_at_fetch: currentVersion,
    };
    writeCache(toCache);
    return { markdown, entries, fromCache: false };
  } catch {
    // Fetch failed — serve stale cache if any (even if app_version mismatch), else error shape.
    if (cached) {
      return { markdown: cached.markdown, entries: cached.entries, fromCache: true };
    }
    return { markdown: null, entries: [], fromCache: false, error: true };
  }
}
