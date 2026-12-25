// The assistant's own "keys": files that decide what it may do next.
//
// Auto-edit and Full auto ask nothing for writes inside the project, so if the
// folder contains home, injected web text could rewrite permissions.json, settings
// or a git hook and grant itself everything. These paths ALWAYS ask, in every mode,
// with no "Always allow". Friction, not a sandbox.
//
// Guards CONTROL files, not whole folders: inside ~/.youcoded and userData only the
// DATA names below are exempt, so a new control file is safe before anyone lists
// it. `specialists/` and `engine/` are deliberately NOT data: they run work and
// configure the model server.
//
// What a Bash command DOES to these paths: protected-config-bash.ts.
import * as os from 'os';
import * as path from 'path';
import { canonicalize, realpathNearestSync } from './guards';
import { spend } from '../../../shared/work-limit';

/** Home-relative folders guarded except for their DATA names (lowercase); the last
 *  three are userData on Linux / macOS / Windows. */
const YOUCODED_DIR = '.youcoded';
const USERDATA_DIRS = ['.config/youcoded', 'library/application support/youcoded', 'appdata/roaming/youcoded'];
/** Home-relative folders guarded in full (no data names). */
const HOME_PROTECTED_DIRS = ['.claude/hooks'];
/** Home-relative single files (lowercase). */
const HOME_PROTECTED_FILES = ['.claude/settings.json', '.claude/settings.local.json'];

/** Where installed plugins live (plugin-home.ts). Not data: writing one still asks. But RUNNING one is what a skill
 *  does, and they sat in ~/.claude/plugins, unguarded, before they moved here. */
const PLUGIN_FILES = '.youcoded/marketplace/claude-code/plugins/';

/** First segments under ~/.youcoded that are plain data, never read back as
 *  authority or run. `repair-*` matches by prefix. */
const YOUCODED_DATA = new Set([
  'sessions', 'cache', 'chatsearch', 'comments', 'loose-file-comments', 'dev-dashboard', 'logs',
  'artifacts.json', 'slug-repair-state.json', 'specialist-usage.json',
]);
/** Same for userData: logs, caches, health records. Everything else stays protected. */
const USERDATA_DATA = new Set([
  'logs', 'perf', 'cache', 'image-cache', 'code cache', 'gpucache', 'gpupersistentcache', 'private-diagnostics',
  'provider-health.json', 'provider-catalog-cache.json', 'curated-models-cache.json', 'gguf-headers-cache.json',
  'buddy-positions.json',
]);
/** The same places as name lists, for judging what a wildcard could stand for (wildcard-path.ts). */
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

/** `cwd`, when it is one automation's own work folder (~/.youcoded/automations/work/<id>), else undefined.
 *  WHY: a run keeps its notes and files there, and the run is promised they need no OK. Exactly one folder
 *  deep, so the brief and server list beside the folders stay protected, and only for a session working in
 *  it: no chat gets a door into any run's folder. */
function ownRunFolder(cwd: string, homes: string[]): string | undefined {
  const c = canonicalize(cwd, cwd).toLowerCase();
  return homes.some((home) => {
    const prefix = `${home.toLowerCase().replace(/\/$/, '')}/${YOUCODED_DIR}/automations/work/`;
    return c.startsWith(prefix) && c.length > prefix.length && !c.slice(prefix.length).includes('/');
  }) ? c : undefined;
}

/** True when the canonical (forward-slash, `..`-resolved) path is one of the protected files. */
function isProtectedConfigCanonical(canonical: string, homes: string[], own?: string): boolean {
  const c = canonical.toLowerCase();
  // Anywhere: a project's git hooks and config, and its Claude settings (which hold hooks).
  if (/\/\.git\/hooks(\/|$)/.test(c) || /\/\.git\/config$/.test(c)) return true;
  if (/\/\.claude\/settings(\.local)?\.json$/.test(c)) return true;
  if (own && (c === own || c.startsWith(`${own}/`))) return false;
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

/** Is this absolute path (`..` resolved) inside an installed plugin, by name and by where it really leads? */
export function isPluginFile(absPath: string, cwd: string, homes: string[]): boolean {
  const inside = (c: string) => homes.some((h) => c.toLowerCase().startsWith(`${h.toLowerCase().replace(/\/$/, '')}/${PLUGIN_FILES}`));
  const typed = canonicalize(absPath, cwd);
  if (!inside(typed)) return false;
  // A link inside a plugin that leads to a control file is that control file.
  const real = realpathNearestSync(absPath);
  if (!real) return true;
  const to = canonicalize(real, cwd);
  return inside(to) || !isProtectedConfigCanonical(to, homes);
}

const END_OF_PATH = /["'\s)`;&|<>$,]/g;

/** The text form of the rule, for scripts, heredocs and unresolved arguments: does it name a control file or folder? */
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
      // Once per path, not per match, or a long path is re-read for each mention.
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

/** Is this directory itself a guarded control folder (commands there can open files by bare name)? */
export function isProtectedConfigDir(absDir: string, cwd: string, homes = homeForms(cwd)): boolean {
  return isProtectedConfigCanonical(canonicalize(absDir, cwd), homes, ownRunFolder(cwd, homes));
}

/** Home as set and as it really is; passed on so a long command looks it up once. */
export function homeForms(cwd: string): string[] {
  const forms = new Set([canonicalize(os.homedir(), cwd)]);
  const real = realpathNearestSync(os.homedir());
  if (real) forms.add(canonicalize(real, cwd));
  return [...forms];
}

/** Would writing `rawPath` change a protected file? Judged on the typed AND real
 *  path (a link in the project counts). `followLinks: false` for non-write lookups. */
export function isProtectedConfigPath(rawPath: string, cwd: string, followLinks = true, homes = homeForms(cwd), folders?: Map<string, string | null>): boolean {
  const typed = canonicalize(rawPath, cwd);
  const own = ownRunFolder(cwd, homes);
  if (isProtectedConfigCanonical(typed, homes, own)) return true;
  if (!followLinks) return false;
  const real = realpathNearestSync(path.resolve(cwd, rawPath), folders);
  return !!real && isProtectedConfigCanonical(canonicalize(real, cwd), homes, own);
}
