import fs from 'fs';
import path from 'path';
import os from 'os';
import { log } from './logger';
import { hostOs } from './headless/host-bridge';
import { isExpired, sanitizeAnnouncementText, type Announcement } from '../shared/announcement';

// The first non-comment line of the repo's announcements.txt that is for this app, cached for the status bar and
// statusline. Line format: `[tags] YYYY-MM-DD: message`; the date (expiry) and tags (`android`, `ios`, `desktop`,
// `all`) are optional. An untagged line is for computer and Android only, never iPhone. Older apps read the first line
// and print tags, so keep a tagged line below any untagged line they should show.

const ANNOUNCEMENTS_URL =
  'https://raw.githubusercontent.com/itsdestin/youcoded/master/announcements.txt';
const CACHE_PATH = path.join(os.homedir(), '.claude', '.announcement-cache.json');
// pid-suffixed temp name: two processes sharing ~/.claude must not race the same .tmp
const TMP_PATH = `${CACHE_PATH}.${process.pid}.tmp`;
const REFRESH_MS = 60 * 60 * 1000; // 1 hour

function writeAtomic(data: Announcement): void {
  fs.mkdirSync(path.dirname(CACHE_PATH), { recursive: true });
  try {
    fs.writeFileSync(TMP_PATH, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(TMP_PATH, CACHE_PATH);
  } catch (e) {
    try { fs.unlinkSync(TMP_PATH); } catch { /* best-effort cleanup */ }
    throw e;
  }
}

type AppKind = 'desktop' | 'android' | 'ios';
function thisApp(): AppKind { return hostOs() ?? 'desktop'; }

// Returns { message, expires? } for a valid unexpired line, or null for
// empty/comments-only/expired input. Callers treat null as "clear the cache."
function parseAnnouncement(text: string, app: AppKind = thisApp()): { message: string; expires?: string } | null {
  for (const line of text.split('\n')) {
    let trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const tagMatch = trimmed.match(/^\[((?:all|android|ios|desktop)(?:\s*,\s*(?:all|android|ios|desktop))*)\]\s*(.*)$/i) // only the known words: "[BETA] news" stays an ordinary line;
    const tags = tagMatch ? tagMatch[1].toLowerCase().split(',').map(t => t.trim()).filter(Boolean) : null;
    // Not for this app: look at the next line. Untagged lines are for the computer and Android apps (see the header).
    if (tags ? !(tags.includes('all') || tags.includes(app)) : app === 'ios') continue;
    if (tagMatch) trimmed = tagMatch[2].trim();
    if (!trimmed) continue;
    const dateMatch = trimmed.match(/^(\d{4}-\d{2}-\d{2}): (.+)$/);
    if (dateMatch) {
      const expires = dateMatch[1];
      // Fetch-time expiry filter: already-past dates are treated as empty.
      // Prevents a freshly-fetched stale entry from ever entering the cache.
      if (isExpired(expires)) return null;
      // WHY sanitize (audit SC-8): see sanitizeAnnouncementText.
      const message = sanitizeAnnouncementText(dateMatch[2]);
      return message ? { message, expires } : null;
    }
    const message = sanitizeAnnouncementText(trimmed);
    return message ? { message } : null;
  }
  return null;
}

// Offline or an error keeps the cache; an empty or expired file writes a cleared one, so the pill disappears.
async function fetchAnnouncement(): Promise<void> {
  let response: Response;
  try {
    response = await fetch(ANNOUNCEMENTS_URL, { signal: AbortSignal.timeout(15_000) });
  } catch {
    return; // offline / DNS failure — leave cache alone
  }
  if (!response.ok) return;

  const text = await response.text();
  const parsed = parseAnnouncement(text);

  const cache: Announcement = parsed
    ? {
        message: parsed.message,
        fetched_at: new Date().toISOString(),
        ...(parsed.expires ? { expires: parsed.expires } : {}),
      }
    : {
        // Clear-propagation write. null (vs. undefined) distinguishes
        // "explicitly cleared" from "no cache file yet" on the reader side.
        message: null,
        fetched_at: new Date().toISOString(),
      };

  try {
    writeAtomic(cache);
    log('INFO', 'Announcements', 'Cache updated', {
      cleared: cache.message === null,
      hasExpiry: !!cache.expires,
    });
  } catch (e) {
    log('ERROR', 'Announcements', 'Cache write failed', { error: String(e) });
  }
}

let refreshTimer: NodeJS.Timeout | null = null;

// Safe to call again: it resets the hourly timer.
export function startAnnouncementService(): void {
  stopAnnouncementService();
  fetchAnnouncement().catch(e =>
    log('ERROR', 'Announcements', 'Initial fetch threw', { error: String(e) }),
  );
  refreshTimer = setInterval(() => {
    fetchAnnouncement().catch(e =>
      log('ERROR', 'Announcements', 'Scheduled fetch threw', { error: String(e) }),
    );
  }, REFRESH_MS);
  // Don't keep the event loop alive just for this — app shutdown shouldn't wait.
  refreshTimer.unref?.();
}

function stopAnnouncementService(): void {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
}

// Exposed for tests
export const __test = { parseAnnouncement };
