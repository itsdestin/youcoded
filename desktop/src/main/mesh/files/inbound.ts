// Mesh project files, section 8 / design 5.7 "Inbound files are checked before anything is written".
//
// WHY this file exists: a tree entry that arrives from another device is a file this app writes INTO THE USER'S PROJECT FOLDER.
// A paired device is trusted to be the user's, but not to (a) write outside the folder, (b) plant a file that executes by itself
// (one crafted `.claude/settings.json` is command execution with no prompt), or (c) carry what this app promises never to move
// (secrets). Every rule below is pure (no disk, no git) so each has a directed test, and each is applied to the WHOLE candidate tree
// before anything is merged or written. A refusal is never silent: the caller reports it by name.
//
// Rules, each named by the `code` an Issue carries:
//   unsafe-name       a path component is `.git`, `.youcoded`, a look-alike (case, Unicode form, trailing dot/space, NTFS stream, 8.3 name,
//                     HFS+ ignorable characters), `.`/`..`, empty, holds a backslash or NUL, is absolute or a drive; or a folder of DEFAULT_IGNORES.
//   link              a symlink (mode 120000) or a gitlink / submodule (160000): never materialised.
//   too-big           a file over the 50 MiB sync cap (the cap applies on IMPORT, not only on staging).
//   too-many/too-deep the tree has more entries or deeper folders than a project this app would ever send.
//   (kept, not refused) never-sync paths are DROPPED (stay in history, never written), and so are, on Windows only, names Windows cannot write. "executes" paths are only
//                     listed: since 2026-12-11 files from a paired device are applied without asking.
import { MAYBE_GENERATED } from './generated';
import { KEYNOTE_MARKS, keyNamed } from './keynote';
import { DEFAULT_IGNORES, MAX_SYNC_FILE_BYTES, isNeverSyncPath } from '../../sync-spaces/guards';

type IssueCode = 'unsafe-name' | 'link' | 'too-big' | 'too-many' | 'too-deep';
export interface Issue { code: IssueCode; path: string; detail: string }

/** One entry of `git ls-tree -r -l`. */
export interface TreeEntry { mode: string; type: string; oid: string; size: number | null; path: string }

const MAX_TREE_ENTRIES = 250_000;
const MAX_TREE_DEPTH = 64;
const MAX_PATH_BYTES = 1024;

// ---- names -----------------------------------------------------------------------------------------------------------------

// HFS+ ignores these code points when comparing names, so ".g‌it" is ".git" on a Mac.
const HFS_IGNORABLE = /[‌‍‎‏‪-‮⁪-⁯﻿]/g;

/** Fold a path component the way the user's possible file systems would: Unicode compatibility form, no ignorables, lower case,
 *  no trailing dots or spaces (Windows), nothing after an NTFS stream marker (`:`). Two components with the same folded form are
 *  the same name somewhere. */
export function foldComponent(c: string): string {
  let s = c.replace(HFS_IGNORABLE, '').normalize('NFKC').toLowerCase();
  const colon = s.indexOf(':');
  if (colon >= 0) s = s.slice(0, colon); // `.git::$INDEX_ALLOCATION`, `.git:stream`
  return s.replace(/[. ]+$/, '');
}

/** The 8.3 short name Windows gives `.git` ("git~1") and its siblings ("git~2"...). */
const SHORT_GIT = /^git~\d+$/;
const SHORT_YOUCODED = /^youcod~\d+$/;

// Folder names of DEFAULT_IGNORES ('node_modules/' -> 'node_modules'): an incoming file inside one would be skipped by sync everywhere,
// so its only purpose is to plant files where nothing looks (a build folder that a tool then runs).
const MAX_ATTRIBUTES_BYTES = 1024 * 1024;
// WHY not the ordinary words (generated.ts): a person's own "build" or "out" folder syncs, so it must be taken in.
const IGNORED_DIRS = new Set(DEFAULT_IGNORES.filter((p) => p.endsWith('/') && !p.includes('*')).map((p) => p.slice(0, -1).toLowerCase()).filter((d) => !MAYBE_GENERATED.includes(d)));

// Device names Windows reserves, with or without an extension ("CON", "aux.c").
const WINDOWS_DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(\..*)?$/i;
/** A path that is an ordinary file elsewhere but that Windows cannot write under this name. WHY apart from `unsafeNameReason`: refusing the whole update for one such
 *  file stopped a project syncing on a Windows device for good. Only that file is left out there (kept in the history, never written, never read as deleted). */
export function windowsCannotWrite(p: string): boolean {
  return p.split('/').some((c) => /[<>:"|?*\x00-\x1f]/.test(c) || /[. ]$/.test(c) || WINDOWS_DEVICE.test(c));
}

/** A name Windows can write, as close to `p` as can be and not taken by another of `all` (Windows compares names without capitals). */
export function windowsName(p: string, all: Iterable<string>): string {
  const clean = p.split('/').map((c) => {
    let s = c.replace(/:/g, '-').replace(/"/g, "'").replace(/[<>|?*\x00-\x1f]/g, '').replace(/[. ]+$/, '') || 'file';
    if (WINDOWS_DEVICE.test(s)) s = `_${s}`;
    return s;
  }).join('/');
  const taken = new Set([...all].map((x) => x.toLowerCase()));
  const dot = clean.lastIndexOf('.') > clean.lastIndexOf('/') + 1 ? clean.lastIndexOf('.') : clean.length;
  let out = clean;
  for (let n = 2; taken.has(out.toLowerCase()); n++) out = `${clean.slice(0, dot)} ${n}${clean.slice(dot)}`;
  return out;
}

/** Why this path is unsafe to write, or null. */
export function unsafeNameReason(p: string): string | null {
  if (p.length === 0) return 'empty path';
  if (Buffer.byteLength(p) > MAX_PATH_BYTES) return 'path too long';
  if (p.includes('\0')) return 'NUL in path';
  if (p.includes('\\')) return 'backslash in path (a separator on Windows)';
  if (p.startsWith('/')) return 'absolute path';
  const parts = p.split('/');
  // a project's comments are the one part of this app's folder that travels: every part below it is checked as anyone's name is
  for (let i = isCommentsSidecar(p) ? 2 : 0; i < parts.length; i++) {
    const c = parts[i];
    if (c === '' ) return 'empty folder name';
    if (c === '.' || c === '..') return 'dot folder';
    // WHY only a bare "C:": "q: notes.md" is an ordinary name elsewhere (and on Windows it is left out by windowsCannotWrite)
    if (/^[a-zA-Z]:$/.test(c) && i === 0) return 'drive letter';
    const f = foldComponent(c);
    if (f === '' ) return 'name is only dots, spaces or marks';
    if (f === '.git' || SHORT_GIT.test(f)) return 'names git\'s own folder';
    if (f === '.youcoded' || SHORT_YOUCODED.test(f)) return 'names this app\'s own folder';
    // A directory component of DEFAULT_IGNORES (the last component may be a plain file named like one, e.g. a file "build": allowed).
    if (i < parts.length - 1 && IGNORED_DIRS.has(f)) return `inside a skipped folder (${f})`;
  }
  return null;
}

export const COMMENTS_DIR = '.youcoded/comments/';
/** `.youcoded/comments/<file>.json`, spelled exactly so: a project's comments (doc-comments-store.ts). Never `.pending/`, its queue of requests on this computer. */
export function isCommentsSidecar(p: string): boolean {
  return p.startsWith(COMMENTS_DIR) && p.endsWith('.json') && !p.startsWith(`${COMMENTS_DIR}.pending/`);
}

/** A file of ours that every other device would refuse the whole update over, so it stays here instead. */
export function cannotTravel(p: string): boolean {
  return unsafeNameReason(p) !== null || p.split('/').length > MAX_TREE_DEPTH;
}

// ---- never sync (inbound) ---------------------------------------------------------------------------------------------------

export interface NeverSyncRule {
  id: string;
  /** name: the file's base name equals it; glob: base name matches a `*` pattern; path: the path ends with these folders and name; dir: a folder of this name is anywhere above. */
  kind: 'name' | 'glob' | 'path' | 'dir' | 'config';
  pattern: string;
  /** A path that must match and one that must not, for the per-entry test. */
  sample: string;
}

/** One test per entry (design 5.7). Matching is case-insensitive and Unicode-normalised, and also sees through a conflict-copy suffix ("x.env (from A, 2026-01-01)").
 *  These also decide what the rewrite of an older Personal history drops: see tests/mesh/files/rewrite-rules.test.ts before changing one. */
export const NEVER_SYNC_INBOUND: readonly NeverSyncRule[] = [
  // the list outgoing staging already applies (guards.ts NEVER_SYNC)
  { id: 'env', kind: 'name', pattern: '.env', sample: 'app/.env' },
  { id: 'env-dot', kind: 'glob', pattern: '.env.*', sample: '.env.production' },
  { id: 'env-suffix', kind: 'glob', pattern: '*.env', sample: 'prod.env' }, // design's own example: "Prod.ENV"
  { id: 'pem', kind: 'glob', pattern: '*.pem', sample: 'certs/site.pem' },
  { id: 'key', kind: 'glob', pattern: '*.key', sample: 'tls/server.key' },
  { id: 'id_rsa', kind: 'glob', pattern: 'id_rsa*', sample: 'id_rsa' },
  { id: 'id_ed25519', kind: 'glob', pattern: 'id_ed25519*', sample: 'id_ed25519.pub' },
  { id: 'credentials-json', kind: 'glob', pattern: '*.credentials.json', sample: 'gcp.credentials.json' },
  // added for inbound (design 5.7)
  { id: 'id_dsa', kind: 'glob', pattern: 'id_dsa*', sample: 'id_dsa' },
  { id: 'id_ecdsa', kind: 'glob', pattern: 'id_ecdsa*', sample: 'id_ecdsa' },
  { id: 'npmrc', kind: 'name', pattern: '.npmrc', sample: 'pkg/.npmrc' },
  { id: 'pypirc', kind: 'name', pattern: '.pypirc', sample: '.pypirc' },
  { id: 'netrc', kind: 'name', pattern: '.netrc', sample: '.netrc' },
  { id: 'pgpass', kind: 'name', pattern: '.pgpass', sample: '.pgpass' },
  { id: 'git-credentials', kind: 'name', pattern: '.git-credentials', sample: '.git-credentials' },
  { id: 'dockercfg', kind: 'name', pattern: '.dockercfg', sample: '.dockercfg' },
  { id: 'docker-config', kind: 'path', pattern: '.docker/config.json', sample: 'home/.docker/config.json' },
  { id: 'aws-credentials', kind: 'path', pattern: '.aws/credentials', sample: '.aws/credentials' },
  { id: 'ssh-dir', kind: 'dir', pattern: '.ssh', sample: '.ssh/config' },
  { id: 'kube-config', kind: 'path', pattern: '.kube/config', sample: '.kube/config' },
  { id: 'pfx', kind: 'glob', pattern: '*.pfx', sample: 'sign.pfx' },
  { id: 'p12', kind: 'glob', pattern: '*.p12', sample: 'sign.p12' },
  { id: 'jks', kind: 'glob', pattern: '*.jks', sample: 'app.jks' },
  { id: 'keystore', kind: 'glob', pattern: '*.keystore', sample: 'release.keystore' },
  { id: 'kdbx', kind: 'glob', pattern: '*.kdbx', sample: 'pw.kdbx' },
  { id: 'tfstate', kind: 'glob', pattern: '*.tfstate', sample: 'infra/terraform.tfstate' },
  { id: 'tfvars', kind: 'glob', pattern: '*.tfvars', sample: 'infra/prod.tfvars' },
  { id: 'service-account', kind: 'glob', pattern: 'service-account*.json', sample: 'service-account-prod.json' },
  { id: 'secrets', kind: 'config', pattern: 'secrets', sample: 'secrets.yaml' },
  { id: 'envrc', kind: 'name', pattern: '.envrc', sample: '.envrc' },
  { id: 'claude-local-settings', kind: 'path', pattern: '.claude/settings.local.json', sample: '.claude/settings.local.json' },
  { id: 'mcp-json', kind: 'name', pattern: '.mcp.json', sample: '.mcp.json' },
  { id: 'ovpn', kind: 'glob', pattern: '*.ovpn', sample: 'vpn/home.ovpn' },
  { id: 'htpasswd', kind: 'name', pattern: '.htpasswd', sample: 'web/.htpasswd' },
  { id: 'credentials-star', kind: 'config', pattern: 'credentials[^.]*', sample: 'credentials' },
];

const globRe = (g: string): RegExp => new RegExp(`^${g.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
// WHY `config`: these two words also name people's own documents (Credentials.pdf, secrets.txt), which must sync. Matched only with no extension or the kind of file that holds settings.
const configRe = (stem: string): RegExp => new RegExp(`^${stem}((\\..*)?\\.(json|ya?ml|toml|ini|env|conf|cfg|properties|xml))?$`);
const compiled = NEVER_SYNC_INBOUND.map((r) => ({ r, re: r.kind === 'glob' ? globRe(r.pattern.toLowerCase()) : r.kind === 'config' ? configRe(r.pattern) : null }));
// "name (from Laptop, 2026-07-03).ext" -> "name.ext": a copy of a secret holds the same secret (as guards.ts isNeverSyncPath does).
const COPY_SUFFIX = / \(from [^()]*\)/g;

/** The id of the first never-sync rule this path trips, or null. Case-insensitive, Unicode-normalised, sees through copy suffixes.
 *  `keynotes`: the "*.key" paths shown to be Keynote presentations (keynote.ts). Given it, those are ordinary files, and everything
 *  under any other "*.key" folder is secret. */
export function neverSyncRule(path: string, keynotes?: ReadonlySet<string>): string | null {
  // a comment quotes its file, so the comments of a file that never leaves this computer stay here too
  if (isCommentsSidecar(path)) return neverSyncRule(path.slice(COMMENTS_DIR.length, -'.json'.length), keynotes);
  let p = path;
  if (keynotes) {
    const named = keyNamed(path);
    if (named.some((k) => k !== path && !keynotes.has(k))) return 'key';
    // (from the longest down, so that each cut is made where the path still reads as it was)
    for (const k of named.filter((n) => keynotes.has(n)).reverse()) p = `${p.slice(0, k.length - 4)}.presentation${p.slice(k.length)}`;
  }
  for (const candidate of [p, p.replace(COPY_SUFFIX, '')]) {
    const parts = candidate.split('/').map(foldComponent);
    const base = parts[parts.length - 1] ?? '';
    const lower = parts.join('/');
    for (const { r, re } of compiled) {
      if (r.kind === 'name' && base === r.pattern) return r.id;
      if (re?.test(base)) return r.id;
      if (r.kind === 'path' && (lower === r.pattern || lower.endsWith(`/${r.pattern}`))) return r.id;
      if (r.kind === 'dir' && parts.slice(0, -1).includes(r.pattern)) return r.id;
    }
  }
  // the outgoing rule too, so the two lists can never disagree in the unsafe direction
  return isNeverSyncPath(p) ? 'outgoing-list' : null;
}

// ---- the whole tree ---------------------------------------------------------------------------------------------------------

/** Parse `git ls-tree -r -l -z` output. Throws on a record it cannot read: a malformed listing is a refusal, never a guess. */
export function parseLsTree(out: string): TreeEntry[] {
  const entries: TreeEntry[] = [];
  for (const rec of out.split('\0')) {
    if (!rec) continue;
    const tab = rec.indexOf('\t');
    if (tab < 0) throw new Error('unreadable tree listing');
    const meta = rec.slice(0, tab).trim().split(/\s+/);
    if (meta.length < 4) throw new Error('unreadable tree listing');
    entries.push({ mode: meta[0], type: meta[1], oid: meta[2], size: meta[3] === '-' ? null : Number(meta[3]), path: rec.slice(tab + 1) });
  }
  return entries;
}

export interface Scan {
  /** Reasons to refuse the whole tip. */
  issues: Issue[];
  /** Paths kept in history and never written to disk (secrets). */
  dropped: string[];
  /** Paths this device cannot write under their names (Windows); kept in history like `dropped`, listed apart so a screen can say which. */
  unwritable: string[];
}

export interface ScanOptions {
  maxFileBytes?: number;
  /** Does the user's file system fold names? Default: Windows and macOS. A test passes true. */
  foldsNames?: boolean;
  /** Can this device not write some names? Default: Windows. A test passes true. */
  windowsNames?: boolean;
  /** More paths this device never writes, beside the never-sync list (the app's own folders in the Personal share). */
  keepOut?: (p: string) => boolean;
  /** Object ids of the "*.key" files that are Keynote presentations (project.ts keynoteBlobs). Without it every "*.key" is secret. */
  keynoteBlobs?: ReadonlySet<string>;
}

/**
 * New names for the paths a file system that folds names would take for another ("Notes.md"/"notes.md", "Docs/"/"docs/", a file beside a folder).
 * WHY from the list alone, in its own order: every computer must choose the same names, so no device name, date or "what is already here".
 */
export function caseRenames(paths: readonly string[]): Map<string, string> {
  const fold = foldComponent;
  // every name in use, per folder, so a new name never takes one that exists further down the list
  const used = new Map<string, Set<string>>();
  for (const p of paths) { const c = p.split('/'); c.forEach((n, i) => { const dir = c.slice(0, i).join('/'); (used.get(dir) ?? used.set(dir, new Set()).get(dir)!).add(fold(n)); }); }
  const taken = new Map<string, { name: string; folder: boolean }>(); const given = new Map<string, string>(); const out = new Map<string, string>();
  for (const p of paths) {
    const c = p.split('/'); let from = ''; let to = '';
    c.forEach((n, i) => {
      const folder = i < c.length - 1; const own = `${from}/${n}/${folder}`;
      let name = given.get(own);
      if (name === undefined) {
        const at = taken.get(`${to}/${fold(n)}`);
        name = !at || (at.name === n && at.folder === folder) ? n : '';
        if (!name) {
          const dot = folder ? -1 : n.lastIndexOf('.'); const stem = dot > 0 ? n.slice(0, dot) : n; const ext = dot > 0 ? n.slice(dot) : '';
          const inUse = used.get(from) ?? used.set(from, new Set()).get(from)!;
          for (let k = 2; !name; k++) { const next = `${stem} ${k}${ext}`; if (!inUse.has(fold(next)) && !taken.has(`${to}/${fold(next)}`)) name = next; }
          inUse.add(fold(name));
        }
        given.set(own, name); taken.set(`${to}/${fold(name)}`, { name, folder });
      }
      from = from ? `${from}/${n}` : n; to = to ? `${to}/${name}` : name;
    });
    if (to !== p) out.set(p, to);
  }
  return out;
}

/** Check a whole candidate tree. `issues` non-empty means the tip is refused (nothing from it is merged or written). */
export function scanTree(entries: readonly TreeEntry[], o: ScanOptions = {}): Scan {
  const max = o.maxFileBytes ?? MAX_SYNC_FILE_BYTES;
  const folds = o.foldsNames ?? (process.platform === 'win32' || process.platform === 'darwin');
  const windows = o.windowsNames ?? process.platform === 'win32';
  const issues: Issue[] = []; const dropped: string[] = []; const unwritable: string[] = [];
  if (entries.length > MAX_TREE_ENTRIES) issues.push({ code: 'too-many', path: '', detail: `${entries.length} entries` });
  const seen = new Map<string, string>();
  const seenDirs = new Map<string, string>();
  // the presentations this tree holds: a file by what is in it, a folder by what it holds at its top
  const keynotes = o.keynoteBlobs && new Set(entries.flatMap((e) => keyNamed(e.path).filter((k) => (k === e.path ? o.keynoteBlobs!.has(e.oid) : KEYNOTE_MARKS.includes(e.path.slice(k.length + 1).split('/')[0])))));
  for (const e of entries) {
    const bad = unsafeNameReason(e.path);
    if (bad) { issues.push({ code: 'unsafe-name', path: e.path, detail: bad }); continue; }
    if (e.mode === '120000' || e.mode === '160000' || e.type === 'commit') { issues.push({ code: 'link', path: e.path, detail: e.mode === '120000' ? 'symbolic link' : 'submodule' }); continue; }
    if (e.mode !== '100644' && e.mode !== '100755') { issues.push({ code: 'unsafe-name', path: e.path, detail: `unexpected file mode ${e.mode}` }); continue; }
    if (e.path.split('/').length > MAX_TREE_DEPTH) issues.push({ code: 'too-deep', path: e.path, detail: 'folders nested too deep' });
    // WHY a much smaller cap for this one name: git parses it on its own, and the versions before 2.39.1 overflow on a huge one (CVE-2022-23521)
    const limit = foldComponent(e.path.split('/').pop()!) === '.gitattributes' ? Math.min(max, MAX_ATTRIBUTES_BYTES) : max;
    if (e.size !== null && e.size > limit) issues.push({ code: 'too-big', path: e.path, detail: `${e.size} bytes` });
    // WHY before the collision check: a file that is never written cannot collide with one that is ("notes." beside "notes"). A secret stays in `dropped`.
    if (windows && windowsCannotWrite(e.path)) { (neverSyncRule(e.path, keynotes) || o.keepOut?.(e.path) ? dropped : unwritable).push(e.path); continue; }
    if (folds) {
      const key = e.path.split('/').map(foldComponent).join('/');
      const parts = key.split('/');
      const prior = seen.get(key);
      // of two names taken for one only the first is ever written (they are renamed apart before an update is applied: caseRenames)
      if (prior !== undefined && prior !== e.path) { unwritable.push(e.path); continue; }
      // a file "a" and a folder "A/b" collide too
      const dirs = parts.slice(0, -1).map((_, i) => parts.slice(0, i + 1).join('/'));
      if (dirs.some((dir) => seen.has(dir)) || (seenDirs.get(key) ?? e.path) !== e.path) { unwritable.push(e.path); continue; }
      seen.set(key, e.path);
      for (const dir of dirs) if (!seenDirs.has(dir)) seenDirs.set(dir, e.path);
    }
    if (neverSyncRule(e.path, keynotes) || o.keepOut?.(e.path)) dropped.push(e.path);
  }
  return { issues, dropped, unwritable };
}
