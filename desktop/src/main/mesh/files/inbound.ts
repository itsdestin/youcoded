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
//   collision         two entries that the user's file system would treat as one name (only when the platform folds names).
//   (kept, not refused) never-sync paths are DROPPED (stay in history, never written), and so are, on Windows only, names Windows cannot write. "executes" paths are only
//                     listed: since 2026-12-11 files from a paired device are applied without asking.
import { DEFAULT_IGNORES, MAX_SYNC_FILE_BYTES, isNeverSyncPath } from '../../sync-spaces/guards';

type IssueCode = 'unsafe-name' | 'link' | 'too-big' | 'too-many' | 'too-deep' | 'collision';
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
const IGNORED_DIRS = new Set(DEFAULT_IGNORES.filter((p) => p.endsWith('/') && !p.includes('*')).map((p) => p.slice(0, -1).toLowerCase()));

// Device names Windows reserves, with or without an extension ("CON", "aux.c").
const WINDOWS_DEVICE = /^(con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³]) *(\..*)?$/i;
/** A path that is an ordinary file elsewhere but that Windows cannot write under this name. WHY apart from `unsafeNameReason`: refusing the whole update for one such
 *  file stopped a project syncing on a Windows device for good. Only that file is left out there (kept in the history, never written, never read as deleted). */
export function windowsCannotWrite(p: string): boolean {
  return p.split('/').some((c) => /[<>:"|?*\x00-\x1f]/.test(c) || /[. ]$/.test(c) || WINDOWS_DEVICE.test(c));
}

/** Why this path is unsafe to write, or null. */
export function unsafeNameReason(p: string): string | null {
  if (p.length === 0) return 'empty path';
  if (Buffer.byteLength(p) > MAX_PATH_BYTES) return 'path too long';
  if (p.includes('\0')) return 'NUL in path';
  if (p.includes('\\')) return 'backslash in path (a separator on Windows)';
  if (p.startsWith('/')) return 'absolute path';
  const parts = p.split('/');
  for (let i = 0; i < parts.length; i++) {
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

// ---- never sync (inbound) ---------------------------------------------------------------------------------------------------

export interface NeverSyncRule {
  id: string;
  /** name: the file's base name equals it; glob: base name matches a `*` pattern; path: the path ends with these folders and name; dir: a folder of this name is anywhere above. */
  kind: 'name' | 'glob' | 'path' | 'dir';
  pattern: string;
  /** A path that must match and one that must not, for the per-entry test. */
  sample: string;
}

/** Versioned, one test per entry (design 5.7: "documented as a versioned file with a test per entry"). Matching is case-insensitive and
 *  Unicode-normalised, and also sees through a conflict-copy suffix ("x.env (from A, 2026-01-01)"). */
const NEVER_SYNC_VERSION = 1;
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
  { id: 'secrets', kind: 'glob', pattern: 'secrets.*', sample: 'secrets.yaml' },
  { id: 'envrc', kind: 'name', pattern: '.envrc', sample: '.envrc' },
  { id: 'claude-local-settings', kind: 'path', pattern: '.claude/settings.local.json', sample: '.claude/settings.local.json' },
  { id: 'mcp-json', kind: 'name', pattern: '.mcp.json', sample: '.mcp.json' },
  { id: 'ovpn', kind: 'glob', pattern: '*.ovpn', sample: 'vpn/home.ovpn' },
  { id: 'htpasswd', kind: 'name', pattern: '.htpasswd', sample: 'web/.htpasswd' },
  { id: 'credentials-star', kind: 'glob', pattern: 'credentials*', sample: 'credentials' },
];

const globRe = (g: string): RegExp => new RegExp(`^${g.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`);
const compiled = NEVER_SYNC_INBOUND.map((r) => ({ r, re: r.kind === 'glob' ? globRe(r.pattern.toLowerCase()) : null }));
// "name (from Laptop, 2026-07-03).ext" -> "name.ext": a copy of a secret holds the same secret (as guards.ts isNeverSyncPath does).
const COPY_SUFFIX = / \(from [^()]*\)/g;

/** The id of the first never-sync rule this path trips, or null. Case-insensitive, Unicode-normalised, sees through copy suffixes. */
export function neverSyncRule(p: string): string | null {
  for (const candidate of [p, p.replace(COPY_SUFFIX, '')]) {
    const parts = candidate.split('/').map(foldComponent);
    const base = parts[parts.length - 1] ?? '';
    const lower = parts.join('/');
    for (const { r, re } of compiled) {
      if (r.kind === 'name' && base === r.pattern) return r.id;
      if (r.kind === 'glob' && re!.test(base)) return r.id;
      if (r.kind === 'path' && (lower === r.pattern || lower.endsWith(`/${r.pattern}`))) return r.id;
      if (r.kind === 'dir' && parts.slice(0, -1).includes(r.pattern)) return r.id;
    }
  }
  // the outgoing rule too, so the two lists can never disagree in the unsafe direction
  return isNeverSyncPath(p) ? 'outgoing-list' : null;
}

// ---- files that execute -----------------------------------------------------------------------------------------------------

export interface ExecRule { id: string; kind: 'name' | 'dir'; pattern: string; sample: string }
/** Files an assistant, an editor, git or a shell runs without being asked (design 5.7 "Files that execute"). `.mcp.json` and `.envrc`
 *  are also never-sync and are dropped before they could be held. */
export const EXEC_RULES: readonly ExecRule[] = [
  { id: 'claude', kind: 'dir', pattern: '.claude', sample: '.claude/settings.json' },
  { id: 'vscode', kind: 'dir', pattern: '.vscode', sample: '.vscode/tasks.json' },
  { id: 'husky', kind: 'dir', pattern: '.husky', sample: '.husky/pre-commit' },
  { id: 'githooks', kind: 'dir', pattern: '.githooks', sample: '.githooks/pre-push' },
  { id: 'gitattributes', kind: 'name', pattern: '.gitattributes', sample: 'sub/.gitattributes' },
  { id: 'gitmodules', kind: 'name', pattern: '.gitmodules', sample: '.gitmodules' },
];
/** The id of the first "executes" rule this path trips, or null. A conflict copy of such a file is not itself run, so copies are not matched
 *  (and a copy of a file that was already approved must not be held again, or the hold would never end). */
export function execRule(p: string): string | null {
  if (COPY_SUFFIX.test(p)) { COPY_SUFFIX.lastIndex = 0; return null; }
  const parts = p.split('/').map(foldComponent);
  const base = parts[parts.length - 1] ?? '';
  for (const r of EXEC_RULES) {
    if (r.kind === 'name' && base === r.pattern) return r.id;
    if (r.kind === 'dir' && parts.slice(0, -1).includes(r.pattern)) return r.id;
  }
  return null;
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
  /** Paths that execute, with the rule that names them. */
  exec: Array<{ path: string; rule: string }>;
}

export interface ScanOptions {
  maxFileBytes?: number;
  /** Does the user's file system fold names? Default: Windows and macOS. A test passes true. */
  foldsNames?: boolean;
  /** Can this device not write some names? Default: Windows. A test passes true. */
  windowsNames?: boolean;
  /** More paths this device never writes, beside the never-sync list (the app's own folders in the Personal share). */
  keepOut?: (p: string) => boolean;
}

/** Check a whole candidate tree. `issues` non-empty means the tip is refused (nothing from it is merged or written). */
export function scanTree(entries: readonly TreeEntry[], o: ScanOptions = {}): Scan {
  const max = o.maxFileBytes ?? MAX_SYNC_FILE_BYTES;
  const folds = o.foldsNames ?? (process.platform === 'win32' || process.platform === 'darwin');
  const windows = o.windowsNames ?? process.platform === 'win32';
  const issues: Issue[] = []; const dropped: string[] = []; const unwritable: string[] = []; const exec: Scan['exec'] = [];
  if (entries.length > MAX_TREE_ENTRIES) issues.push({ code: 'too-many', path: '', detail: `${entries.length} entries` });
  const seen = new Map<string, string>();
  const seenDirs = new Map<string, string>();
  for (const e of entries) {
    const bad = unsafeNameReason(e.path);
    if (bad) { issues.push({ code: 'unsafe-name', path: e.path, detail: bad }); continue; }
    if (e.mode === '120000' || e.mode === '160000' || e.type === 'commit') { issues.push({ code: 'link', path: e.path, detail: e.mode === '120000' ? 'symbolic link' : 'submodule' }); continue; }
    if (e.mode !== '100644' && e.mode !== '100755') { issues.push({ code: 'unsafe-name', path: e.path, detail: `unexpected file mode ${e.mode}` }); continue; }
    if (e.path.split('/').length > MAX_TREE_DEPTH) issues.push({ code: 'too-deep', path: e.path, detail: 'folders nested too deep' });
    if (e.size !== null && e.size > max) issues.push({ code: 'too-big', path: e.path, detail: `${e.size} bytes` });
    // WHY before the collision check: a file that is never written cannot collide with one that is ("notes." beside "notes"). A secret stays in `dropped`.
    if (windows && windowsCannotWrite(e.path)) { (neverSyncRule(e.path) || o.keepOut?.(e.path) ? dropped : unwritable).push(e.path); continue; }
    if (folds) {
      const key = e.path.split('/').map(foldComponent).join('/');
      const prior = seen.get(key);
      if (prior !== undefined && prior !== e.path) issues.push({ code: 'collision', path: e.path, detail: `same name as ${prior} on this kind of file system` });
      else seen.set(key, e.path);
      // a file "a" and a folder "A/b" collide too
      const parts = key.split('/');
      for (let i = 1; i < parts.length; i++) {
        const dir = parts.slice(0, i).join('/');
        const f = seen.get(dir);
        if (f !== undefined) issues.push({ code: 'collision', path: e.path, detail: `folder has the name of the file ${f}` });
        if (!seenDirs.has(dir)) seenDirs.set(dir, e.path);
      }
      const d = seenDirs.get(key);
      if (d !== undefined && d !== e.path) issues.push({ code: 'collision', path: e.path, detail: `file has the name of a folder holding ${d}` });
    }
    if (neverSyncRule(e.path) || o.keepOut?.(e.path)) { dropped.push(e.path); continue; }
    const x = execRule(e.path);
    if (x) exec.push({ path: e.path, rule: x });
  }
  return { issues, dropped, unwritable, exec };
}

/** A name for the copy of an entry that cannot be written under its own name: never used to overwrite. */
export function safeCopyLabel(deviceName: string): string {
  const s = deviceName.normalize('NFC').replace(/[^\p{L}\p{N} _.-]/gu, '_').replace(/^[. ]+/, '').slice(0, 40).trim();
  return s || 'device';
}
