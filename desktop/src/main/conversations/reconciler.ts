// Catch-up scan of ~/.claude/projects for sessions run outside the app, at startup and periodically.
// The live path stays authoritative; the upsert merge keeps the newest, so re-scanning is safe.
// WHY every disk call is async: it walks every transcript on the main process (guarded by
// tests/main-blocking-calls.test.ts).
import fs from 'node:fs';
import path from 'node:path';
import { readSessionTranscriptMeta, readSessionTranscriptMetaCached } from '../session-browser';
import { ccProjectSlug, isAutomationSlug } from '../slug-encoding';
import { transcriptSkipReason, MIN_TRANSCRIPT_BYTES } from './lane-guards';
import type { ConversationStore } from './conversation-store';
import type { ConversationRecord } from './store-core';

// Never create records from malformed ids (e.g. a mistyped auto-title).
const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ReconcileOpts {
  projectsDir: string;   // ~/.claude/projects
  topicsDir: string;     // ~/.claude/topics
  store: ConversationStore;
  device: string;
  // Injected for tests. Best-effort: a throw must not abort the scan.
  mirror: (localJsonlPath: string, projectKey: string, sessionId: string) => void;
  // This device's known folders, to recover the exact folder name for a CC slug.
  knownFolders?: string[];
}

// Slug → exact basename from known folders: the slug's last segment truncates hyphenated names,
// and a key differing from the live path's basename(cwd) orphans a duplicate transcript.
// Lowercased for Windows case drift.
async function buildSlugToName(knownFolders: string[] | undefined): Promise<Map<string, string>> {
  const m = new Map<string, string>();
  for (const folder of knownFolders ?? []) {
    try {
      // CC slugs realpath(cwd), falling back to the raw path, so do the same.
      let resolved: string;
      try { resolved = await fs.promises.realpath(folder); } catch { resolved = folder; }
      m.set(ccProjectSlug(resolved).toLowerCase(), path.basename(folder));
    }
    catch { /* unslugifiable path — skip */ }
  }
  return m;
}

// Existing record's name, else the known folder, else the truncated slug segment.
function resolveProjectName(
  existing: ConversationRecord | null,
  slug: string,
  slugToName: Map<string, string>,
): string {
  return existing?.projectName || slugToName.get(slug.toLowerCase()) || projectNameFromSlug(slug);
}

// Last resort: the path is not recoverable from a slug, so take its last segment (truncates
// hyphenated names; the live path corrects it next time the session runs in the app).
function projectNameFromSlug(slug: string): string {
  const parts = slug.split('-').filter(Boolean);
  return parts.length ? parts[parts.length - 1] : slug;
}

// Topic file beats the derived title; placeholders count as absent.
async function readTopicTitle(topicsDir: string, sessionId: string): Promise<string> {
  try {
    const t = (await fs.promises.readFile(path.join(topicsDir, `topic-${sessionId}`), 'utf8')).trim();
    if (t && t !== 'New Session' && t !== 'Untitled') return t;
  } catch { /* no topic file */ }
  return '';
}

// A mirror failure must never kill the scan.
function safeMirror(opts: ReconcileOpts, localJsonlPath: string, projectKey: string, sessionId: string): void {
  try { opts.mirror(localJsonlPath, projectKey, sessionId); }
  catch { /* mirror is best-effort; the record write already landed */ }
}

// Returns the number of records actually upserted.
export async function reconcile(opts: ReconcileOpts): Promise<number> {
  let upserts = 0;
  let slugs: string[] = [];
  try { slugs = await fs.promises.readdir(opts.projectsDir); } catch { return 0; }
  // WHY: a Claude automation's saved session is not a conversation; adopting it would put it in the chat list.
  slugs = slugs.filter((s) => !isAutomationSlug(s));

  // Exact folder names for known folders.
  const slugToName = await buildSlugToName(opts.knownFolders);

  // One list() pass, not get() per transcript: get() heals by listing the whole dir (O(n²)).
  // If it fails, everything upserts as new and the merge absorbs it.
  const existingById = new Map<string, ConversationRecord>();
  // 'claude' only: this scans CC's projects dir.
  try {
    for (const r of await opts.store.list('claude')) existingById.set(r.id, r);
  } catch { /* degraded: upsert merges safely */ }

  for (const slug of slugs) {
    const dir = path.join(opts.projectsDir, slug);
    let files: string[] = [];
    // A non-directory or unreadable entry is skipped.
    try { files = (await fs.promises.readdir(dir)).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
    for (const file of files) {
      const sessionId = file.replace(/\.jsonl$/, '');
      // Phantom-id guard.
      if (!SESSION_UUID_RE.test(sessionId)) continue;
      const jsonlPath = path.join(dir, file);
      // One bad file must never abort the scan.
      try {
        // Skip symlinks: an older sync linked transcripts into the home-dir slug, and following
        // them tags every one with the home basename. lstat (not stat) is load-bearing.
        const st = await fs.promises.lstat(jsonlPath);
        if (transcriptSkipReason(st, MIN_TRANSCRIPT_BYTES)) continue;

        const existing = existingById.get(sessionId) ?? null;
        // Tail timestamp only (no title read), cached on size+mtime.
        const gateMeta = await readSessionTranscriptMetaCached(jsonlPath, st, false);
        // lastActive is the transcript's content timestamp: mtimes lie after a sync or restore.
        const lastActive = gateMeta.lastTimestampMs ? new Date(gateMeta.lastTimestampMs).toISOString() : null;

        if (existing && lastActive && Date.parse(existing.lastActive) >= Date.parse(lastActive)) {
          // Record is as fresh as the file; still mirror (a no-op when unchanged).
          safeMirror(opts, jsonlPath, resolveProjectName(existing, slug, slugToName), sessionId);
          continue;
        }
        // No parseable timestamp on a >500-byte file means corrupt: no record (it would be EPOCH and
        // re-upsert every scan) and no mirroring of corrupt bytes into the durable copy.
        if (!lastActive) continue;

        const projectName = resolveProjectName(existing, slug, slugToName);
        // Title: topic file, else the first user message.
        let title = await readTopicTitle(opts.topicsDir, sessionId);
        if (!title && !existing?.title) {
          title = (await readSessionTranscriptMeta(jsonlPath, true)).fallbackTitle || '';
        }
        const upserted = await opts.store.upsert({
          id: sessionId,
          // CC-only directory, as above.
          provider: 'claude',
          projectName,
          title: title || undefined,
          lastActive,
          device: opts.device,
          // projectName (the portable key), not the CC slug.
          transcriptRef: `claude/transcripts/${projectName}/${sessionId}.jsonl`,
        });
        // The same id can appear under a second slug dir later in this scan.
        existingById.set(sessionId, upserted);
        // Count before the mirror, so a mirror throw cannot un-count the write.
        upserts++;
        safeMirror(opts, jsonlPath, projectName, sessionId);
      } catch {
        // One bad file skipped — the scan continues.
      }
    }
  }
  return upserts;
}
