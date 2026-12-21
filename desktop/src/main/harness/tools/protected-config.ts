// The assistant's own "keys": files that decide what it is allowed to do next.
//
// WHY (security hardening 2026-10-30, audit finding F-04): in Auto-edit and Full auto a Write/Edit
// inside the project asks nothing, and if the open folder is (or contains) the home folder, the
// assistant could rewrite ~/.youcoded/permissions.json (the saved "Always allow" list, re-read on
// every decision), the mode file, YouCoded's settings, ~/.claude/settings.json (its hooks), or a
// git hook that runs on the next commit. A text injected from a web page could therefore grant
// itself everything. These paths now ALWAYS ask, in every mode, with no "Always allow" — the same
// kind of floor as the secret-path and removal floors. Friction, not a sandbox (Bash can still be
// spelled many ways); the Bash check (protected-config-bash.ts) catches the plain spellings.
//
// NARROWED 2026-12-13 (Destin: reads of the assistant's own chat history asked every time in Full auto):
// the floor guards CONTROL files, not the whole folders. Inside ~/.youcoded and YouCoded's userData
// folder, only the names in the two DATA lists below are exempt — everything else, including any file
// added later, stays protected, so a new control file is safe before anyone remembers to list it.
// `specialists/` and `engine/` are deliberately NOT data: specialist definitions run work and engine
// presets configure the local model server.
//
// The stop itself (what a Bash command DOES to these paths) lives in protected-config-bash.ts.
import * as os from 'os';
import * as path from 'path';
import { canonicalize, realpathNearestSync } from './guards';
import { spend } from '../../../shared/work-limit';

/** Home-relative folders guarded except for their DATA names (lowercase). The last three are YouCoded's
 *  own userData folder on Linux / macOS / Windows. */
const YOUCODED_DIR = '.youcoded';
const USERDATA_DIRS = ['.config/youcoded', 'library/application support/youcoded', 'appdata/roaming/youcoded'];
/** Home-relative folders guarded in full (no data names). */
const HOME_PROTECTED_DIRS = ['.claude/hooks'];
/** Home-relative single files (lowercase). */
const HOME_PROTECTED_FILES = ['.claude/settings.json', '.claude/settings.local.json'];

/** First path segment under ~/.youcoded that is plain data: nothing the assistant reads back as authority
 *  or runs. Checked against the code that reads each one (2026-12-13). `repair-*` is matched by prefix. */
const YOUCODED_DATA = new Set([
  'sessions', 'cache', 'chatsearch', 'comments', 'loose-file-comments', 'dev-dashboard', 'logs',
  'artifacts.json', 'slug-repair-state.json', 'specialist-usage.json',
]);
/** The same for YouCoded's userData folder: logs, caches and health records. Everything else there
 *  (settings, engine, the MCP servers, secrets, stores) stays protected. */
const USERDATA_DATA = new Set([
  'logs', 'perf', 'cache', 'image-cache', 'code cache', 'gpucache', 'gpupersistentcache', 'private-diagnostics',
  'provider-health.json', 'provider-catalog-cache.json', 'curated-models-cache.json', 'gguf-headers-cache.json',
  'buddy-positions.json',
]);
/** The same files and folders as lists of names, for judging what a wildcard could stand for (wildcard-path.ts). The data names are left
 *  to the plain check, which runs on whatever comes out. */
export const PROTECTED_PLACES: readonly string[][] = [
  ...[YOUCODED_DIR, ...USERDATA_DIRS, ...HOME_PROTECTED_DIRS, ...HOME_PROTECTED_FILES].map((p) => p.split('/')), ['.git', 'hooks'], ['.git', 'config'],
];
const isYoucodedData = (seg: string): boolean => YOUCODED_DATA.has(seg) || seg.startsWith('repair-');
const isUserdataData = (seg: string): boolean => USERDATA_DATA.has(seg);

/** Is `rel` (home-relative, lowercase, forward slashes) the folder itself or a control entry inside it? */
function insideGuarded(rel: string, dir: string, isData: (seg: string) => boolean): boolean {
  if (rel === dir) return true;
  if (!rel.startsWith(dir + '/')) return false;
  return !isData(rel.slice(dir.length + 1).split('/')[0]);
}

/** True when the canonical (forward-slash, `..`-resolved) path is one of the protected files. */
function isProtectedConfigCanonical(canonical: string, homes: string[]): boolean {
  const c = canonical.toLowerCase();
  // Anywhere: a project's git hooks and git config, and its Claude settings (which hold hooks).
  if (/\/\.git\/hooks(\/|$)/.test(c) || /\/\.git\/config$/.test(c)) return true;
  if (/\/\.claude\/settings(\.local)?\.json$/.test(c)) return true;
  for (const home of homes) {
    const h = home.toLowerCase().replace(/\/$/, '');
    if (!c.startsWith(h + '/')) continue;
    const rel = c.slice(h.length + 1);
    if (HOME_PROTECTED_FILES.includes(rel)) return true;
    if (HOME_PROTECTED_DIRS.some((d) => rel === d || rel.startsWith(d + '/'))) return true;
    if (insideGuarded(rel, YOUCODED_DIR, isYoucodedData)) return true;
    if (USERDATA_DIRS.some((d) => insideGuarded(rel, d, isUserdataData))) return true;
  }
  return false;
}

const END_OF_PATH = /["'\s)`;&|<>$,]/g;

/** The text form of the same rule, for places that only have text to look at (an interpreter script, a heredoc,
 *  an argument we cannot resolve): does it name a protected control file or folder? Data names under the two
 *  guarded roots do not count, so `python3 … ~/.youcoded/sessions/…` is not a mention. */
export function mentionsProtectedConfig(text: string): boolean {
  spend(20 + text.length);
  const lower = text.toLowerCase();
  const roots: Array<[RegExp, (seg: string) => boolean]> = [
    [/(?<![\w.-])\.youcoded(?![\w])/g, isYoucodedData],
    [/(?<![\w-])(?:\.config[\\/]youcoded|library[\\/]application support[\\/]youcoded|appdata[\\/]roaming[\\/]youcoded)(?![\w])/g, isUserdataData],
  ];
  for (const [re, isData] of roots) {
    let end = -1;
    let lastUp = -1;
    for (const m of lower.matchAll(re)) {
      const from = m.index! + m[0].length;
      if (!/[\\/]/.test(lower[from] ?? '')) return true; // the folder itself, or a quote/space/comma after it
      if (from >= end) {
        // WHY once per path and not once per match: one path that names the folder thousands of times was read to its end each time.
        END_OF_PATH.lastIndex = from;
        end = END_OF_PATH.exec(lower)?.index ?? lower.length;
        const ups = [...lower.slice(from, end).matchAll(/[\\/]\.\.(?![^\\/])/g)];
        lastUp = ups.length > 0 ? from + ups[ups.length - 1].index! : -1;
      }
      const name = /^[^\\/]*/.exec(lower.slice(from + 1, Math.min(end, from + 200)))![0];
      if (name === '' || !isData(name) || lastUp >= from) return true;
    }
  }
  return /(?:^|[\s"'=:\/\\])(?:\.claude[\/\\](?:settings(?:\.local)?\.json|hooks\b)|\.git[\/\\](?:hooks\b|config\b))/.test(lower);
}

/** Is this absolute directory itself a guarded control folder (not a data folder inside one)? A command that
 *  runs from there could open a control file by its bare name. */
export function isProtectedConfigDir(absDir: string, cwd: string, homes = homeForms(cwd)): boolean {
  return isProtectedConfigCanonical(canonicalize(absDir, cwd), homes);
}

/** The home folder as set and as it really is. A command with many words asks once and passes it on: finding it waits for the disk. */
export function homeForms(cwd: string): string[] {
  const forms = new Set([canonicalize(os.homedir(), cwd)]);
  const real = realpathNearestSync(os.homedir());
  if (real) forms.add(canonicalize(real, cwd));
  return [...forms];
}

/** Would writing `rawPath` change one of the protected files? Judged on the typed path AND where
 *  it really leads (a link in the project pointing at ~/.youcoded/permissions.json counts).
 *  `followLinks: false` skips the link lookup (a filesystem call) for a path that is only being
 *  looked at, never a write target. */
export function isProtectedConfigPath(rawPath: string, cwd: string, followLinks = true, homes = homeForms(cwd), folders?: Map<string, string | null>): boolean {
  const typed = canonicalize(rawPath, cwd);
  if (isProtectedConfigCanonical(typed, homes)) return true;
  if (!followLinks) return false;
  const real = realpathNearestSync(path.resolve(cwd, rawPath), folders);
  return !!real && isProtectedConfigCanonical(canonicalize(real, cwd), homes);
}
