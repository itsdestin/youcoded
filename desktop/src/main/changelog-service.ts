// Fetches and caches CHANGELOG.md for the UpdatePanel. The cache is keyed on the app version,
// so installing an update invalidates it.

import * as fs from 'fs';
import * as path from 'path';
import * as https from 'https';
import { app } from 'electron';
import { parseChangelog, ChangelogEntry } from './changelog-parser';
import { atomicWriteSync } from './atomic-write';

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
  try {
    atomicWriteSync(cachePath(), JSON.stringify(data, null, 2));
  } catch (err) {
    // Best-effort: a failed cache write must not fail the fetch.
    console.warn('[changelog-service] cache write failed:', err);
  }
}

function fetchRemote(url: string, redirectsLeft = 5): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'YouCoded' }, timeout: FETCH_TIMEOUT_MS }, (res: any) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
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
      // Decode once at the end: per-chunk decoding garbles characters split across chunks.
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
    // Even a cache from another app version beats an error.
    if (cached) {
      return { markdown: cached.markdown, entries: cached.entries, fromCache: true };
    }
    return { markdown: null, entries: [], fromCache: false, error: true };
  }
}
