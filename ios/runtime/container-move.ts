// container-move.ts — repairs saved file paths after iOS moves the app's data folder. Runs once at start, before the
// backend loads (the iPhone build injects it in front of the backend: build-backend.mjs).
//
// WHY (2026-12-07, Destin's iPhone, card #89): the skills list showed three add-ons as bare "Plugin" cards with no
// description, while the same add-ons on his computer showed their real skills. Read off the phone: the app's data
// folder is /var/mobile/Containers/Data/Application/<ID>/…, and iOS gave it a NEW <ID> between two installs
// (80BCB57E… → 79FC5CAE…). Every path the app had saved (where each add-on is installed, which folder a
// conversation belongs to) still named the old <ID>, which no longer exists. iOS documents that this folder can
// move on an update or a restore, so the paths are corrected whenever it has.
//
// What it does: remembers the <ID> it last ran under. When that differs, every small .json file under ~/.claude and
// ~/.youcoded has the old <ID> replaced by the current one, and the per-folder conversation folders (named after a
// path, so they carry the <ID> too) are renamed. Synchronous on purpose: nothing may read a stale path first, and it is one small file read on
// every launch after the first.
//
// Conversations too (2026-12-07, build 13 on Destin's iPhone: "cant resume session"). The first version left the
// conversation files (.jsonl) as written, calling them history. But each one's first line says which folder the
// conversation belongs to, and the app reopens a conversation BY that folder: with the old <ID> there, every
// conversation from before an update answered "Couldn't resume this conversation." So the <ID> is corrected inside
// them as well. All of it, not only the first line: the assistant reads its earlier steps back when a conversation
// is reopened, and would otherwise go on using file paths that no longer exist. The marker carries a version so a
// phone that already ran the first version runs this once more.
// Claude Code's conversations and records too (2026-12-11, build 44 on Destin's iPhone). Claude Code did not run on
// the phone when the above was written. After an update, a Claude Code chat made before it showed its folder as
// "Application-Support-userdata-No-folder", listed no session files, and when continued started in Documents and
// asked "Trust this folder?": its conversation file (~/.claude/projects) still named the old <ID>, as did
// ~/.claude.json (Claude Code's own record of folders) and the app's records beside its "No folder" folder.
import fs from 'fs';
import path from 'path';

const ID = '[0-9A-Fa-f]{8}-(?:[0-9A-Fa-f]{4}-){3}[0-9A-Fa-f]{12}';
/** The <ID> inside a path, and inside a folder name made from a path (slashes turned into dashes). */
const IN_PATH = new RegExp(`(/Containers/Data/Application/)(${ID})(?=/)`, 'g');
const IN_SLUG = new RegExp(`(-Containers-Data-Application-)(${ID})(?=-)`, 'g');

/** Folders never opened: large, and holding other people's files (add-on code, themes), not this app's records. */
const SKIP = new Set(['node_modules', 'marketplaces', 'wecoded-themes', 'youcoded-marketplace-cache', 'chatsearch', '.git']);
const MAX_FILE = 8 * 1024 * 1024;
/** A conversation larger than this is left alone rather than held in memory whole (far above any seen: 1.3 MB). */
const MAX_TRANSCRIPT = 200 * 1024 * 1024;
/** Raised when the repair learns to correct something more, so phones that ran an older one run it once again. */
const REPAIR_VERSION = 3;

export interface MoveReport { from: string[]; files: number; folders: number }

function currentId(home: string): string | null {
  const m = new RegExp(`/Containers/Data/Application/(${ID})(?:/|$)`).exec(home);
  return m ? m[1] : null;
}

function rewrite(text: string, id: string, seen: Set<string>): string {
  const swap = (_all: string, lead: string, old: string) => { if (old.toLowerCase() !== id.toLowerCase()) seen.add(old); return lead + id; };
  return text.replace(IN_PATH, swap).replace(IN_SLUG, swap);
}

function fixFiles(dir: string, id: string, report: MoveReport, seen: Set<string>, depth = 0): void {
  if (depth > 6) return;
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; /* benign: the folder is not there on a new install */ }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) { if (!SKIP.has(e.name)) fixFiles(full, id, report, seen, depth + 1); continue; }
    if (!e.isFile() || !e.name.endsWith('.json')) continue;
    fixOneFile(full, id, report, seen);
  }
}

function fixOneFile(full: string, id: string, report: MoveReport, seen: Set<string>): void {
  try {
    if (fs.statSync(full).size > MAX_FILE) return;
    const before = fs.readFileSync(full, 'utf8');
    const after = rewrite(before, id, seen);
    if (after === before) return;
    // Written beside the file and moved over it, so a launch cut short never leaves half a file. The file keeps its
    // permissions (~/.claude.json holds keys and is private).
    const tmp = `${full}.moving`;
    fs.writeFileSync(tmp, after, { mode: fs.statSync(full).mode & 0o777 });
    fs.renameSync(tmp, full);
    report.files++;
  } catch { /* benign: one unreadable or absent file is skipped; the rest are still corrected */ }
}

/** Correct the <ID> inside every conversation file, one folder level under `sessions`. */
function fixTranscripts(sessions: string, id: string, report: MoveReport, seen: Set<string>): void {
  let folders: string[];
  try { folders = fs.readdirSync(sessions); } catch { return; /* benign: no conversations yet */ }
  for (const folder of folders) {
    let names: string[];
    try { names = fs.readdirSync(path.join(sessions, folder)); } catch { continue; /* benign: not a folder */ }
    for (const name of names) {
      if (!name.endsWith('.jsonl')) continue;
      const full = path.join(sessions, folder, name);
      try {
        if (fs.statSync(full).size > MAX_TRANSCRIPT) continue;
        // WHY latin1: it maps every byte to one character and back, so nothing else in the file can change (the
        // path is plain ASCII), and a large conversation takes half the memory it would as decoded text.
        const before = fs.readFileSync(full, 'latin1');
        const after = rewrite(before, id, seen);
        if (after === before) continue;
        const tmp = `${full}.moving`;
        // WHY the date is kept (Destin's iPhone, 2026-12-11: after an update every earlier chat said "just now"): the
        // chat list sorts and dates chats by when their file last changed, and this correction is not a change to the chat.
        const was = fs.statSync(full);
        fs.writeFileSync(tmp, after, 'latin1');
        fs.utimesSync(tmp, was.atime, was.mtime);
        fs.renameSync(tmp, full);
        report.files++;
      } catch { /* benign: one unreadable conversation is skipped; it stays as it was */ }
    }
  }
}

function renameFolders(parent: string, id: string, report: MoveReport, seen: Set<string>): void {
  let names: string[];
  try { names = fs.readdirSync(parent); } catch { return; /* benign: no such folder on this install */ }
  for (const name of names) {
    const renamed = rewrite(name, id, seen);
    if (renamed === name) continue;
    const from = path.join(parent, name);
    const to = path.join(parent, renamed);
    try {
      if (!fs.existsSync(to)) { fs.renameSync(from, to); report.folders++; continue; }
      // Both exist (conversations were started under each <ID>): bring the old one's files across, never over a file.
      for (const child of fs.readdirSync(from)) {
        if (!fs.existsSync(path.join(to, child))) fs.renameSync(path.join(from, child), path.join(to, child));
      }
      if (fs.readdirSync(from).length === 0) fs.rmdirSync(from);
      report.folders++;
    } catch { /* benign: a folder that cannot be moved stays where it was, as before this file existed */ }
  }
}

/** Correct saved paths if the app's data folder moved since the last launch. Returns what changed, or null when
 *  nothing had to (the usual case), or when `home` is not an iOS app folder at all. */
export function moveContainerPaths(home: string): MoveReport | null {
  const id = currentId(home);
  if (!id) return null;
  const marker = path.join(home, '.youcoded', '.container-id');
  const stamp = `${id} v${REPAIR_VERSION}`;
  try { if (fs.readFileSync(marker, 'utf8').trim() === stamp) return null; } catch { /* benign: first launch with this check, or a new install */ }
  const report: MoveReport = { from: [], files: 0, folders: 0 };
  const seen = new Set<string>();
  // The app's own records live beside Documents, in Library (AppPaths.swift: userData); same <ID>, same repair.
  const userData = path.join(path.dirname(home), 'Library', 'Application Support', 'userdata');
  for (const root of [path.join(home, '.claude'), path.join(home, '.youcoded'), userData]) fixFiles(root, id, report, seen);
  fixOneFile(path.join(home, '.claude.json'), id, report, seen);
  for (const parent of [path.join(home, '.youcoded', 'sessions'), path.join(home, '.claude', 'projects')]) renameFolders(parent, id, report, seen);
  // After the renames, so every conversation is found in the folder it ends up in.
  fixTranscripts(path.join(home, '.youcoded', 'sessions'), id, report, seen);
  fixTranscripts(path.join(home, '.claude', 'projects'), id, report, seen);
  report.from = [...seen];
  try {
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, stamp + '\n');
  } catch { /* benign: without the marker the same check simply runs again next launch and finds nothing to change */ }
  return report;
}

// Run now, when loaded as part of the iPhone backend (never when a test imports the function).
if ((process.platform as string) === 'ios' || process.env.YOUCODED_HOST_OS === 'ios') {
  const report = moveContainerPaths(process.env.HOME ?? '');
  if (report && (report.files || report.folders)) {
    console.log(`[container-move] iOS moved the app's data folder (was ${report.from.join(', ')}); corrected ${report.files} file(s) and ${report.folders} folder(s)`);
  }
}
