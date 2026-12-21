// Catch-up scan (design §1): sessions run OUTSIDE the app (bare `claude` in a
// terminal) never fire the live transcript-event path, so on startup (and a
// slow periodic tick) we walk ~/.claude/projects and upsert records for what
// we find. The live path remains authoritative — the upsert merge keeps the
// newest data, so re-scanning is always safe.
//
// WHY every disk call here is async (perf, 2026-09-23): this scan runs at
// startup and every 30 minutes over EVERY transcript ever written, on the
// main process. It used to readdir/lstat each one synchronously, freezing
// every window for the whole walk — longer the more history you have. Each
// file now costs one awaited lstat, so the event loop gets a turn between
// files (typing, tab switches and chat updates are served mid-scan), and an
// unchanged transcript's tail read is answered from the Resume Browser's
// size+mtime cache instead of re-reading 64 KB. Guard: PROTECTED (whole file)
// in tests/main-blocking-calls.test.ts.
import fs from 'node:fs';
import path from 'node:path';
import { readSessionTranscriptMeta, readSessionTranscriptMetaCached } from '../session-browser';
import { ccProjectSlug } from '../slug-encoding';
import { firstCwd, isForeignCwd } from '../transcript-cwd';
import { classifyPair, heldForkIds, holdDivergedChat } from './slug-repair-state';
import { transcriptSkipReason, MIN_TRANSCRIPT_BYTES } from './lane-guards';
import type { ConversationStore } from './conversation-store';
import type { ConversationRecord } from './store-core';

// Canonical Claude Code session id gate (this is now the ONLY copy — the legacy
// index's SESSION_UUID_RE was deleted with its writers in Plan 2c). The
// phantom-id lesson from the Resume Browser incident: never create records from
// malformed ids (e.g. an auto-title typo like `3f3a5cccc-…`, nine c's).
const SESSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface ReconcileOpts {
  projectsDir: string;   // ~/.claude/projects
  topicsDir: string;     // ~/.claude/topics
  store: ConversationStore;
  device: string;
  // Injected so tests don't need a real space; production passes a closure over
  // transcript-mirror + the Conversations root. Best-effort — a throw here must
  // not abort the scan (see safeMirror).
  mirror: (localJsonlPath: string, projectKey: string, sessionId: string) => void;
  // Absolute paths of folders this device knows about (managed projects + saved
  // folders). Used to recover the EXACT folder name for a CC slug instead of the
  // lossy last-segment truncation — see resolveProjectName.
  knownFolders?: string[];
}

// This device's folders, keyed by the CC slug they produce. CC slugs realpath(cwd), so both spellings
// are keys. WHY a list: different folders can share a slug ('a.b' and 'a-b'); the chat's own cwd says
// which. Keys are lowercased so Windows case drift cannot miss.
interface KnownFolder { folder: string; real: string; name: string }

async function foldersBySlug(knownFolders: string[] | undefined): Promise<Map<string, KnownFolder[]>> {
  const m = new Map<string, KnownFolder[]>();
  for (const folder of knownFolders ?? []) {
    try {
      let real: string;
      try { real = await fs.promises.realpath(folder); } catch { real = folder; }
      const entry = { folder, real, name: path.basename(folder) };
      for (const slug of new Set([ccProjectSlug(folder), ccProjectSlug(real)].map((v) => v.toLowerCase()))) {
        m.set(slug, [...(m.get(slug) ?? []), entry]);
      }
    } catch { /* benign: an unslugifiable saved folder just is not matched */ }
  }
  return m;
}

// A transcript's first cwd never changes, so one answer per file lasts the whole run of the app.
const firstCwdSeen = new Map<string, string>();

/** The known folder this chat ran in, or null. The transcript is only opened when the record does not
 *  already say so (or two folders share the slug). */
async function folderOfChat(
  jsonlPath: string, existing: ConversationRecord | null, candidates: KnownFolder[],
): Promise<KnownFolder | null> {
  if (candidates.length === 0) return null;
  if (candidates.length === 1 && existing && recordNames(existing, candidates[0])) return candidates[0];
  if (existing?.originalPath && isForeignCwd(existing.originalPath)) return null; // made on another OS
  const cwd = firstCwdSeen.get(jsonlPath) ?? await firstCwd(jsonlPath);
  if (!cwd) return null;
  firstCwdSeen.set(jsonlPath, cwd);
  if (isForeignCwd(cwd)) return null;
  const at = path.resolve(cwd);
  return candidates.find((c) => at === path.resolve(c.folder) || at === path.resolve(c.real)) ?? null;
}

const transcriptRefFor = (projectName: string, sessionId: string) => `claude/transcripts/${projectName}/${sessionId}.jsonl`;

function recordNames(rec: ConversationRecord, f: KnownFolder): boolean {
  return rec.originalPath === f.folder && rec.projectName === f.name && rec.transcriptRef === transcriptRefFor(f.name, rec.id);
}

/** Renaming a record moves its sync copy to another name. True when a copy under the old or new name
 *  holds messages this computer's transcript lacks, and vice versa. */
async function divergedCopies(spaceRoot: string, jsonlPath: string, sessionId: string, names: string[]): Promise<string[]> {
  const copies: string[] = [];
  let forked = false;
  for (const name of names) {
    const copy = path.join(spaceRoot, transcriptRefFor(name, sessionId));
    try { await fs.promises.access(copy); } catch { continue; } // benign: no copy under this name
    copies.push(copy);
    if (await classifyPair(copy, jsonlPath) === 'fork') forked = true;
  }
  return forked ? [jsonlPath, ...copies] : [];
}

// Exact folder name when this device knows the folder; else an existing record's
// name; else the lossy truncation (corrected by the live path next in-app run).
function resolveProjectName(
  existing: ConversationRecord | null,
  slug: string,
  candidates: KnownFolder[],
): string {
  return existing?.projectName || candidates.at(-1)?.name || projectNameFromSlug(slug);
}

// LAST-RESORT fallback used only when the folder is NOT among this device's
// known folders (see foldersBySlug/resolveProjectName, which recover the exact
// basename first). A CC slug is the cwd with separators flattened to '-'
// (ccProjectSlug); the original path is not recoverable from the slug alone,
// so this takes the LAST slug segment — a TRUNCATION for hyphenated names
// ('...-youcoded-dev' → 'dev'). Acceptable as a fallback because it's internally
// consistent (transcriptRef and the mirror key use the same string) and the live
// path corrects it the next time the session runs in the app.
function projectNameFromSlug(slug: string): string {
  const parts = slug.split('-').filter(Boolean);
  return parts.length ? parts[parts.length - 1] : slug;
}

// Topic-file title wins over the derived fallback (matches session-browser
// precedence). Placeholders ('New Session' / 'Untitled') are treated as absent
// so the derived fallback still applies.
async function readTopicTitle(topicsDir: string, sessionId: string): Promise<string> {
  try {
    const t = (await fs.promises.readFile(path.join(topicsDir, `topic-${sessionId}`), 'utf8')).trim();
    if (t && t !== 'New Session' && t !== 'Untitled') return t;
  } catch { /* no topic file */ }
  return '';
}

// Mirror is best-effort housekeeping — a throw (space dir unwritable, disk full)
// must never kill the catch-up scan. Isolated so the loop continues.
function safeMirror(opts: ReconcileOpts, localJsonlPath: string, projectKey: string, sessionId: string): void {
  try { opts.mirror(localJsonlPath, projectKey, sessionId); }
  catch { /* mirror is best-effort; the record write already landed */ }
}

// Returns the number of records that were actually upserted (not counting
// files that were skipped, already-fresh, or failed).
export async function reconcile(opts: ReconcileOpts): Promise<number> {
  let upserts = 0;
  let slugs: string[] = [];
  // No projects dir → nothing to reconcile.
  try { slugs = await fs.promises.readdir(opts.projectsDir); } catch { return 0; }

  const folders = await foldersBySlug(opts.knownFolders);
  const held = heldForkIds();

  // PERF (review fix): preload ALL existing records in ONE list() pass instead
  // of store.get() per transcript. get() runs heal(), which readdirs the whole
  // provider dir — per-file gets made the scan O(n²) in dirents (measured 2.8s
  // steady-state at 600 records, every startup + 30-min tick). list() heals
  // once in a single pass. On list failure the map stays empty and the scan
  // degrades to create-everything upserts, which the store's merge absorbs
  // safely (newest data wins).
  const existingById = new Map<string, ConversationRecord>();
  // WHY hardcoded 'claude' (not a sessionProvider param, unlike service.ts's
  // per-session write path): this reconciler ONLY ever scans opts.projectsDir
  // (~/.claude/projects) — it is CC-only by definition, so there is no other
  // provider it could ever need to thread here.
  try {
    for (const r of await opts.store.list('claude')) existingById.set(r.id, r);
  } catch { /* degraded: treat everything as new; upsert merges safely */ }

  for (const slug of slugs) {
    const dir = path.join(opts.projectsDir, slug);
    const candidates = folders.get(slug.toLowerCase()) ?? [];
    let files: string[] = [];
    // A non-directory entry (or an unreadable dir) just yields no files.
    try { files = (await fs.promises.readdir(dir)).filter((f) => f.endsWith('.jsonl')); } catch { continue; }
    for (const file of files) {
      const sessionId = file.replace(/\.jsonl$/, '');
      // Malformed ids never become records (phantom-id guard).
      if (!SESSION_UUID_RE.test(sessionId)) continue;
      const jsonlPath = path.join(dir, file);
      // Per-file isolation (review carry-forward): a store lock-timeout throw,
      // an unreadable transcript, or a meta-read error on ONE file must never
      // abort the whole catch-up scan — skip the file, keep scanning.
      try {
        // Skip FOREIGN-SLUG SYMLINKS. The LEGACY sync / resume-browser machinery
        // (slug rewriting + foreign-slug symlinks — deleted in Plan 2c, NOT a
        // Claude Code behavior) symlinks a session's real transcript into the
        // HOME-dir project slug:
        //   C--Users-desti/<id>.jsonl  ->  ../C--Users-desti-<proj>/<id>.jsonl
        // Verified on a real machine: 687 such symlinks, ALL in the home slug.
        // Following them tags every linked conversation with the home basename
        // ('desti') and buckets all transcripts together. lstat does NOT follow
        // the link, so the symlink is detected here and skipped; the real
        // transcript is processed normally in its true cwd slug. A genuine
        // home-dir session is a REAL file and is kept.
        // Symlink + junk-size gate now lives in lane-guards.ts so the chatsearch
        // index builder and NativeHome share ONE implementation. lstat (not stat)
        // is load-bearing: it does not follow the link.
        const st = await fs.promises.lstat(jsonlPath);
        if (transcriptSkipReason(st, MIN_TRANSCRIPT_BYTES)) continue;

        const existing = existingById.get(sessionId) ?? null;
        // Gate read: tail timestamp only (wantTitle=false). Computing the title
        // here wasted a 256KB head read on every fresh-but-untitled record each
        // scan — the title is only needed on the upsert branch below.
        // Cached on size+mtime (the lstat above — the file itself, never a
        // link): an unchanged transcript gives the same tail answer, so a
        // steady-state pass re-reads only the files that actually grew. Same
        // cache and same assumption the Resume Browser already relies on.
        const gateMeta = await readSessionTranscriptMetaCached(jsonlPath, st, false);
        // lastActive from the transcript's own content timestamp — mtimes lie
        // after any sync/restore (the 627-file rebump incident).
        const lastActive = gateMeta.lastTimestampMs ? new Date(gateMeta.lastTimestampMs).toISOString() : null;

        // Where the chat ran, from its own transcript: a terminal session has no other source for it.
        const home = held.has(sessionId) ? null : await folderOfChat(jsonlPath, existing, candidates);
        if (home && existing?.projectName && existing.projectName !== home.name) {
          const diverged = await divergedCopies(opts.store.root(), jsonlPath, sessionId, [existing.projectName, home.name]);
          if (diverged.length) { // hold, and leave the record and both copies as they are
            await holdDivergedChat(opts.store, sessionId, diverged);
            continue;
          }
        }
        const projectName = home?.name ?? resolveProjectName(existing, slug, candidates);
        const location = home ? { originalPath: home.folder } : {};

        if (existing && lastActive && Date.parse(existing.lastActive) >= Date.parse(lastActive)) {
          // Record already as fresh as the file — only its location may need correcting. Still mirror
          // (cheap size check inside mirror makes a no-op copy when unchanged).
          if (home && !recordNames(existing, home)) {
            // No lastActive: a correction must never read as new activity.
            existingById.set(sessionId, await opts.store.upsert({
              id: sessionId, provider: 'claude', projectName, ...location,
              transcriptRef: transcriptRefFor(projectName, sessionId),
            }));
          }
          safeMirror(opts, jsonlPath, projectName, sessionId);
          continue;
        }
        // Corrupt-transcript guard (review fix): a >500-byte file with NO
        // parseable tail timestamp is corrupt (the UUID/junk gates set the
        // precedent for refusing bad inputs). Creating a record would stamp
        // EPOCH lastActive and re-upsert on EVERY scan forever (the freshness
        // gate never passes for EPOCH), and an EXISTING record must not be
        // touched on the say-so of a corrupt file. Skip entirely — no record,
        // and no mirroring of corrupt bytes into the durable space copy.
        if (!lastActive) continue;

        // Title resolution only when needed: topic file first (cheap), then the
        // derived first-user-message title via a second meta read with
        // wantTitle=true. The double tail-read on this branch is acceptable —
        // it only happens for records that actually upsert.
        let title = await readTopicTitle(opts.topicsDir, sessionId);
        if (!title && !existing?.title) {
          title = (await readSessionTranscriptMeta(jsonlPath, true)).fallbackTitle || '';
        }
        const upserted = await opts.store.upsert({
          id: sessionId,
          // WHY hardcoded (same as the list() call above): every id this loop
          // sees came from opts.projectsDir — a CC-only directory — so
          // 'provider'/'transcriptRef' below can never be anything but 'claude'.
          provider: 'claude',
          projectName,
          ...location,
          title: title || undefined,
          lastActive, // non-null here — the corrupt-guard above filtered null
          device: opts.device,
          // transcriptRef uses projectName (the portable projectKey), NOT the CC slug.
          transcriptRef: transcriptRefFor(projectName, sessionId),
        });
        // Keep the preload map current: the SAME session id can appear under a
        // second slug dir later in the scan (session-browser dedups by longest
        // slug for the same reason) — the second sighting must see this upsert,
        // not the stale preload.
        existingById.set(sessionId, upserted);
        // Count only AFTER the upsert lands, and BEFORE the best-effort mirror,
        // so a mirror throw never un-counts a successful record write.
        upserts++;
        safeMirror(opts, jsonlPath, projectName, sessionId);
      } catch {
        // One bad file skipped — the scan continues.
      }
    }
  }
  return upserts;
}
