// Keeps stale notes from creeping back in (hygiene audit 2026-12-09, "Proposed fixes" item 8).
//
// Three checks, one tool, no network:
//   refs   a file path or "Pinned by <test>" named in a CODE COMMENT must exist
//   links  a relative markdown link or a backticked repo path in the app repo's *.md must exist
//   hooks  every ~/.claude/<file> a hook script READS must have a writer in the app (or be Claude Code's own)
//
// Usage: node scripts/hygiene-check.mjs [refs|links|hooks|all] [--json]
//        exit 1 when anything is missing; every miss prints as file:line.
//
// WHY it lives here and not in the workspace: the app repo's own CI has no workspace beside it, so the
// check has to run from the app repo alone. A path that only the workspace can answer (docs/..., scripts/...,
// .claude/..., cards/...) is checked when the workspace sits next to the app repo and SKIPPED, with a count,
// when it does not — never failed, because the app CI could not have known.
//
// Misses that are deliberate (an example name, a path inside a test fixture, a file Claude Code owns) go in
// desktop/scripts/hygiene-allowlist.json, each with a written reason. An entry with no reason is itself a failure.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const APP_ROOT = path.resolve(HERE, '..', '..');
export const ALLOWLIST_PATH = path.join(HERE, 'hygiene-allowlist.json');

// Directories whose comments are scanned (relative to the app root).
export const COMMENT_DIRS = ['desktop/src', 'desktop/hook-scripts', 'app/src', 'scripts'];
const COMMENT_EXT = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.kt', '.java', '.sh']);
// File extensions that make a token "path-looking".
const PATH_EXT = '(?:tsx?|kt|kts|mjs|cjs|js|sh|md|java|py|ya?ml|json)';
// Top-level names only the workspace can answer for.
const WORKSPACE_ONLY = new Set(['docs', 'scripts', '.claude', 'cards', 'worktrees', 'wecoded-marketplace', 'wecoded-themes', 'youcoded-core', 'youcoded-admin', 'youcoded-dev']);
// Folders that exist only after a build or install; a comment naming into them is not a dead address.
const BUILT_DIRS = /(^|\/)(node_modules|dist|build|release|out|coverage|\.gradle|\.git)(\/|$)/;

// Addresses that live on a user's machine or on the web, never in a repo: Claude Code / toolkit state, plugin
// folders, the updater's cache, and bare-domain URLs (a scheme-less raw.githubusercontent.com/... in prose).
const USER_MACHINE = /^(toolkit-state|superpowers|update-cache|plugins|marketplaces)\/|^[a-z0-9-]+(\.[a-z0-9-]+)+\.(com|io|org|net|dev)\//i;

// A line that says the file is gone (retired, deleted, replaces, no longer exists...) names it AS HISTORY: the
// note is already telling the reader it is dead, so reporting it would only force the history out of the comment.
// WHY only these words, and only on the SAME line (review, 2026-12-09): broad words like "old",
// "moved" or "legacy" on a neighbouring line exempted live-looking dead pointers ("see gone.ts for
// the old behaviour"), defeating the check. A history note must say plainly the file is gone.
export const HISTORY_WORDS = /\b(retired|deleted|former(?:ly)?|replaces|replaced|supersedes|superseded|removed|no longer exists?|shut down)\b/i;

// ---------- file index ----------

/** Every file in a repo that is tracked or untracked-but-not-ignored (so a file another session just added counts). */
export function listFiles(root) {
  try {
    const run = (args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] }).split('\n').filter(Boolean);
    return [...new Set([...run(['ls-files']), ...run(['ls-files', '--others', '--exclude-standard'])])];
  } catch {
    return walk(root, root);
  }
}
function walk(dir, root, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.git' || e.name === 'node_modules') continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, root, out);
    else out.push(path.relative(root, p).replaceAll('\\', '/'));
  }
  return out;
}

/** The workspace root when this app repo sits inside one (docs/MAP.md + CLAUDE.md beside a youcoded/ folder), else null. */
export function findWorkspace(appRoot = APP_ROOT) {
  const up = path.resolve(appRoot, '..');
  return fs.existsSync(path.join(up, 'docs', 'MAP.md')) && fs.existsSync(path.join(up, 'CLAUDE.md')) ? up : null;
}

// Top-level folders of the app repo itself: a path starting anywhere else may belong to a sibling repo.
const APP_TOP = new Set(['desktop', 'app', 'docs', 'scripts', 'shared-fixtures', 'packaging', 'gradle', 'src', 'tests', '.github']);

// Sibling repos that sit beside the app repo in a workspace. A path into one is answered from that checkout when present.
export const SIBLING_REPOS = ['wecoded-marketplace', 'wecoded-themes', 'wecoded-themes-plugin', 'youcoded-core', 'youcoded-office', 'youcoded-runtime', 'youcoded-admin'];

/** Folders that may hold a checkout of a sibling repo: beside the app repo, in the workspace, and in the shared workspace a session worktree hangs off. */
export function siblingRoots(appRoot, workspace) {
  const bases = new Set([path.resolve(appRoot, '..')]);
  if (workspace) {
    bases.add(workspace);
    const i = workspace.indexOf(`${path.sep}worktrees${path.sep}`);
    if (i > 0) bases.add(workspace.slice(0, i)); // a session worktree's shared parent workspace
  }
  return [...bases];
}

/** A resolver that answers "does this named path exist?": 'ok' | 'missing' | 'skipped' (workspace-only and workspace absent). */
export function makeResolver({ appRoot = APP_ROOT, workspace = findWorkspace(appRoot), appFiles = listFiles(appRoot), wsFiles = null, siblingBases = siblingRoots(appRoot, workspace) } = {}) {
  const appSet = new Set(appFiles);
  const appDirs = new Set();
  const byBase = new Map();
  const suffixIdx = appFiles;
  for (const f of appFiles) {
    for (let d = path.posix.dirname(f); d && d !== '.'; d = path.posix.dirname(d)) appDirs.add(d);
    const b = path.posix.basename(f);
    (byBase.get(b) ?? byBase.set(b, []).get(b)).push(f);
  }
  // Every folder name the app repo has anywhere (main, renderer, doc-comments...): a path starting with one is the app's to answer for.
  const appFolderNames = new Set([...APP_TOP, ...[...appDirs].map((d) => path.posix.basename(d))]);
  const wsList = workspace ? (wsFiles ?? listFiles(workspace)) : [];
  const wsSet = new Set(wsList);
  const wsDirs = new Set();
  for (const f of wsList) for (let d = path.posix.dirname(f); d && d !== '.'; d = path.posix.dirname(d)) wsDirs.add(d);
  const appHas = (p) => appSet.has(p) || appDirs.has(p.replace(/\/$/, ''));
  const wsHas = (p) => wsSet.has(p) || wsDirs.has(p.replace(/\/$/, ''));

  // Sibling checkouts that exist on this machine, and (lazily) their file lists for bare-name lookups.
  const siblingDirs = (repo) => siblingBases.map((b) => path.join(b, repo)).filter((d) => fs.existsSync(d) && d !== appRoot);
  const sibFileCache = new Map();
  const sibFiles = (dir) => sibFileCache.get(dir) ?? sibFileCache.set(dir, listFiles(dir)).get(dir);
  const anySiblingHasBase = (name) => SIBLING_REPOS.some((r) => siblingDirs(r).some((d) => sibFiles(d).some((f) => f === name || f.endsWith('/' + name))));

  // Is any sibling repo checked out? When none is, a path that names a folder the app repo does not have
  // (worker/src/..., mascots/...) probably lives in a sibling, and the check cannot know: skip it, never fail it.
  const anySibling = () => SIBLING_REPOS.some((r) => siblingDirs(r).length);
  const siblingHas = (clean) => SIBLING_REPOS.some((r) => siblingDirs(r).some((d) => fs.existsSync(path.join(d, clean)) || sibFiles(d).some((f) => f.endsWith('/' + clean))));

  return {
    workspacePresent: !!workspace,
    /** token: a path as written; fromFile: repo-relative file that names it (for ./relative forms). */
    resolve(token, fromFile = '') {
      const t = token.replace(/^\.\//, '').replace(/\/+$/, (m) => m);
      const clean = t.replace(/\/$/, '');
      const dir = fromFile ? path.posix.dirname(fromFile) : '.';
      const rel = path.posix.normalize(path.posix.join(dir, clean));
      // 1. as written, from the app root, from the naming file, and under desktop/ (the commonest short form)
      for (const c of [clean, rel, `desktop/${clean}`, `desktop/src/${clean}`, `app/src/main/java/${clean}`, `app/src/${clean}`]) {
        if (appHas(c)) return 'ok';
      }
      // 1b. a path into a sibling repo: answered from that checkout when any is present, skipped (never failed) when none is.
      const head = clean.split('/')[0];
      if (SIBLING_REPOS.includes(head)) {
        const inner = clean.slice(head.length + 1);
        const dirs = siblingDirs(head);
        if (!dirs.length) return 'skipped';
        if (!inner) return 'ok';
        if (dirs.some((d) => fs.existsSync(path.join(d, inner)))) return 'ok';
        // A worktree checkout can lag the shared one; only a path absent from every copy is dead.
        return 'missing';
      }
      // 2. leading repo folder: youcoded/desktop/x -> desktop/x
      if (clean.startsWith('youcoded-dev/')) {
        const inner = clean.slice('youcoded-dev/'.length);
        if (!workspace) return 'skipped';
        // A session worktree of the workspace may lag the shared checkout; either copy answers.
        return wsHas(inner) || siblingBases.some((b) => fs.existsSync(path.join(b, inner))) ? 'ok' : 'missing';
      }
      if (clean.startsWith('youcoded/') && appHas(clean.slice('youcoded/'.length))) return 'ok';
      // 3. tail match: `renderer/state/x.ts` written without its src/ prefix, or `Foo.kt` bare. Any file that ENDS with the token.
      if (!clean.includes('..')) {
        const base = path.posix.basename(clean);
        const hits = byBase.get(base);
        if (hits && (clean === base || hits.some((f) => f === clean || f.endsWith('/' + clean)))) return 'ok';
        // a directory tail, e.g. `main/sync-spaces`
        if (!hits) for (const d of appDirs) if (d.endsWith('/' + clean)) return 'ok';
      }
      // 3b. a bare file name (no directory) that exists nowhere in the app is only dead if no sibling repo has it either.
      if (!clean.includes('/') && anySiblingHasBase(clean)) return 'ok';
      // WHY (first CI run, 2026-12-09): the app's own CI has no sibling repo beside it, so a bare name
      // like relay-room.ts (the marketplace Worker's) cannot be answered there; skip it, never fail it.
      if (!clean.includes('/') && !anySibling()) return 'skipped';
      // 3c. a path written relative to a sibling repo's root (worker/src/x.ts inside wecoded-marketplace, mascots/README.md inside wecoded-themes).
      if (clean.includes('/') && !clean.includes('..') && !appFolderNames.has(clean.split('/')[0])) {
        if (siblingHas(clean)) return 'ok';
        if (!anySibling()) return 'skipped';
      }
      // 4. the workspace
      const first = clean.split('/')[0];
      if (workspace) {
        if (wsHas(clean) || wsHas(rel)) return 'ok';
        if (byBaseWs(wsList, clean)) return 'ok';
        return 'missing';
      }
      if (WORKSPACE_ONLY.has(first)) return 'skipped';
      // A bare script name (run-dev.sh, verify.sh) may live only in the workspace; unanswerable without it.
      if (!clean.includes('/') && /\.(sh|mjs|py)$/.test(clean)) return 'skipped';
      return 'missing';
    },
  };
}
function byBaseWs(wsList, clean) {
  return wsList.some((f) => f === clean || f.endsWith('/' + clean));
}

// ---------- allowlist ----------

export function loadAllowlist(file = ALLOWLIST_PATH) {
  if (!fs.existsSync(file)) return { entries: {}, errors: [] };
  const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  const errors = [];
  const entries = {};
  for (const kind of ['refs', 'links', 'hooks']) {
    entries[kind] = raw[kind] ?? [];
    entries[kind].forEach((e, i) => {
      if (!e.token) errors.push(`hygiene-allowlist.json: ${kind}[${i}] has no "token"`);
      if (!e.reason || !String(e.reason).trim()) errors.push(`hygiene-allowlist.json: ${kind}[${i}] (${e.token}) has no "reason" — every exception must say why`);
    });
  }
  return { entries, errors };
}
/** Is this miss covered by an allowlist entry? An entry matches by token, and by file too when it names one (a file ending-match). */
export function allowed(list, miss) {
  return (list || []).some((e) => e.token === miss.token && (!e.file || miss.file === e.file || miss.file.endsWith(e.file)));
}

// ---------- 1. comment references ----------

/** The comment text on each line of a source file: [{ line, text }]. Line comments and block comments; `#` for shell. */
export function extractComments(source, ext) {
  const out = [];
  const lines = source.split('\n');
  const hashStyle = ext === '.sh';
  let inBlock = false;
  lines.forEach((raw, i) => {
    if (hashStyle) {
      const m = raw.match(/(?:^|\s)#(?!!)\s?(.*)$/);
      if (m) out.push({ line: i + 1, text: m[1] });
      return;
    }
    let rest = raw;
    let text = '';
    if (inBlock) {
      const end = rest.indexOf('*/');
      if (end === -1) { out.push({ line: i + 1, text: rest }); return; }
      text += rest.slice(0, end) + ' ';
      rest = rest.slice(end + 2);
      inBlock = false;
    }
    // Look for // (not part of a URL scheme) or /* in what remains.
    for (;;) {
      const lineIdx = rest.search(/(^|[^:"'`\\])\/\//);
      const blockIdx = rest.indexOf('/*');
      if (lineIdx === -1 && blockIdx === -1) break;
      const lineAt = lineIdx === -1 ? Infinity : lineIdx + (rest[lineIdx] === '/' ? 0 : 1);
      if (lineAt < blockIdx || blockIdx === -1) { text += ' ' + rest.slice(lineAt + 2); rest = ''; break; }
      const end = rest.indexOf('*/', blockIdx + 2);
      if (end === -1) { text += ' ' + rest.slice(blockIdx + 2); inBlock = true; rest = ''; break; }
      text += ' ' + rest.slice(blockIdx + 2, end);
      rest = rest.slice(end + 2);
    }
    if (text.trim()) out.push({ line: i + 1, text });
  });
  return out;
}

const SLASH_PATH = new RegExp(String.raw`(?<![\w@~$.:/\\'’-])((?:\.{0,2}/)?(?:[A-Za-z0-9_.-]+/)+[A-Za-z0-9_.-]*[A-Za-z0-9_]\.` + PATH_EXT + String.raw`)(?![\w/-])`, 'g');
const BARE_FILE = new RegExp(String.raw`(?<![\w@~$./\\:-])([A-Za-z][A-Za-z0-9_-]*\.(?:kt|tsx?|mjs|sh|py))(?![\w/-])`, 'g');
const DIR_PATH = /(?<![\w@~$.:/\\-])((?:docs|desktop|app|scripts|tests)\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*\/)(?![\w-])/g;
const PINNED = /[Pp]inned\s+by\s+(?:the\s+)?(?:tests?\s+)?[`'"]?([A-Za-z0-9_./-]+)/g;

/** Path-looking tokens in one comment string. `pinned` tokens must exist as test files. */
export function tokensInComment(text) {
  const found = new Map();
  const add = (tok, kind) => { if (!found.has(tok)) found.set(tok, kind); };
  for (const m of text.matchAll(SLASH_PATH)) {
    // "a.ts/b.ts" is two files joined by a slash, not one path.
    const parts = m[1].split('/');
    if (parts.length > 1 && parts.slice(0, -1).every((p) => /\.\w{1,4}$/.test(p))) parts.forEach((p) => add(p, 'path'));
    else add(m[1], 'path');
  }
  for (const m of text.matchAll(DIR_PATH)) add(m[1], 'path');
  for (const m of text.matchAll(BARE_FILE)) add(m[1], 'path');
  for (const m of text.matchAll(PINNED)) {
    const tok = m[1].replace(/[.,;:)]+$/, '');
    if (/\.test\b|\.(?:tsx?|mjs|kt|py|js)$/.test(tok) || tok.includes('/')) found.set(tok, 'pinned'); // a "Pinned by" name is judged as a test file even if the path pass saw it first
  }
  return [...found].map(([token, kind]) => ({ token, kind }));
}
function skipToken(tok) {
  // Runtime folders that exist on a user's machine, not in the repo.
  if (/^(\.claude|\.youcoded|\.claude-plugin|userData)\//.test(tok)) return true;
  if (USER_MACHINE.test(tok)) return true;
  return /[*{}<>$]|^https?:|^~|^\/|node_modules|\.\.\.|^\w+\.\w+$/.test(tok) && !/^[A-Za-z][\w-]*\.(?:kt|tsx?|mjs|sh|py)$/.test(tok)
    || BUILT_DIRS.test(tok);
}

export function checkCommentRefs({ appRoot = APP_ROOT, resolver = makeResolver({ appRoot }), allowlist = loadAllowlist().entries.refs ?? [] } = {}) {
  const misses = [];
  let skipped = 0;
  let checked = 0;
  for (const rel of resolver.__files ?? listFiles(appRoot)) {
    if (!COMMENT_DIRS.some((d) => rel === d || rel.startsWith(d + '/'))) continue;
    if (!COMMENT_EXT.has(path.extname(rel))) continue;
    if (/\.test\.|(^|\/)(__tests__|tests|test|fixtures|vendor)\//.test(rel)) continue; // fixtures name made-up paths on purpose
    let src;
    try { src = fs.readFileSync(path.join(appRoot, rel), 'utf8'); } catch { continue; }
    const cs = extractComments(src, path.extname(rel));
    cs.forEach((c, k) => {
      const prev = cs[k - 1]?.line === c.line - 1 ? cs[k - 1].text : '';
      const next = cs[k + 1]?.line === c.line + 1 ? cs[k + 1].text : '';
      // Wrapped names: "doc-comments-" ends one comment line and "store.ts" starts the next.
      const wrapHead = /(?:^|[\s(`/])([A-Za-z0-9_]+(?:-[A-Za-z0-9_]+)*-)\s*$/.exec(prev)?.[1] ?? '';
      for (let { token, kind } of tokensInComment(c.text)) {
        if (kind === 'path' && wrapHead && c.text.replace(/^[\s*]+/, '').startsWith(token) && !token.includes('/')) token = wrapHead + token;
        if (kind === 'path' && skipToken(token)) continue;
        // A neighbouring line saying "retired", "used to", "replaces" makes this a history note, not a pointer.
        if (kind === 'path' && HISTORY_WORDS.test(c.text)) { skipped++; continue; }
        checked++;
        let verdict = resolver.resolve(token, rel);
        // A "Pinned by" name with no extension may be a bare test stem.
        if (verdict === 'missing' && kind === 'pinned' && !/\.\w+$/.test(token)) {
          verdict = ['.test.ts', '.test.tsx', '.test.mjs'].some((e) => resolver.resolve(token + e, rel) === 'ok') ? 'ok' : 'missing';
        }
        if (verdict === 'skipped') { skipped++; continue; }
        if (verdict === 'ok') continue;
        const miss = { file: rel, line: c.line, token, kind };
        if (!allowed(allowlist, miss)) misses.push(miss);
      }
    });
  }
  return { misses, skipped, checked };
}

// ---------- 2. markdown links and backticked paths ----------

const MD_SKIP = /(^|\/)(CHANGELOG\.md|node_modules)(\/|$)|^docs\/archive\//;

/** Targets in one markdown file: [{ line, token, kind: 'link' | 'code' }]. Fenced blocks are skipped (examples), links and inline code are not. */
export function extractMarkdownRefs(text) {
  const out = [];
  let fenced = false;
  text.split('\n').forEach((raw, i) => {
    if (/^\s*(```|~~~)/.test(raw)) { fenced = !fenced; return; }
    if (fenced) return;
    for (const m of raw.matchAll(/\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
      const target = m[1].split('#')[0].split('?')[0];
      if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('/') || target.startsWith('<')) continue;
      out.push({ line: i + 1, token: target, kind: 'link' });
    }
    const isHistory = HISTORY_WORDS.test(raw);
    for (const m of raw.matchAll(/`([^`\n]+)`/g)) {
      const tok = m[1].trim();
      if (isHistory) continue; // a line saying the thing is retired/removed names it as history
      if (/\s/.test(tok) || !tok.includes('/')) continue;
      if (/[*{}<>$|]|^https?:|^~|^\/|node_modules|\.\.\.|^[a-z]+:\/\//i.test(tok) || BUILT_DIRS.test(tok)) continue;
      if (!new RegExp(String.raw`^(?:\.{0,2}/)?[A-Za-z0-9_.@-]+(?:/[A-Za-z0-9_.@-]+)*(?:\.` + PATH_EXT + String.raw`|/)$`).test(tok)) continue;
      // A trailing-slash folder (`files/`, `tmp/`) is often a runtime folder on a user's machine; only repo-looking roots are checked.
      if (tok.endsWith('/') && !/^(?:\.\/|\.\.\/)?(docs|desktop|app|scripts|tests|src|\.github|youcoded-dev|wecoded-[a-z]+|youcoded-[a-z]+)\//.test(tok)) continue;
      if (/^(\.claude|\.youcoded|\.claude-plugin|userData)\//.test(tok) || USER_MACHINE.test(tok)) continue;
      out.push({ line: i + 1, token: tok, kind: 'code' });
    }
  });
  return out;
}

export function checkMarkdown({ appRoot = APP_ROOT, resolver = makeResolver({ appRoot }), files = listFiles(appRoot), allowlist = loadAllowlist().entries.links ?? [] } = {}) {
  const misses = [];
  let skipped = 0;
  let checked = 0;
  for (const rel of files) {
    if (!rel.endsWith('.md') || MD_SKIP.test(rel)) continue;
    let text;
    try { text = fs.readFileSync(path.join(appRoot, rel), 'utf8'); } catch { continue; }
    for (const r of extractMarkdownRefs(text)) {
      checked++;
      // Markdown links are file-relative by definition; a link that resolves only by tail-matching is still wrong.
      let verdict;
      if (r.kind === 'link') {
        const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), r.token));
        verdict = resolver.resolve(target, '') === 'ok' && (resolverHasExact(resolver, appRoot, target)) ? 'ok' : 'missing';
        if (verdict === 'missing' && resolver.resolve(r.token, rel) === 'skipped') verdict = 'skipped';
      } else {
        verdict = resolver.resolve(r.token, rel);
      }
      if (verdict === 'skipped') { skipped++; continue; }
      if (verdict === 'ok') continue;
      const miss = { file: rel, line: r.line, token: r.token, kind: r.kind };
      if (!allowed(allowlist, miss)) misses.push(miss);
    }
  }
  return { misses, skipped, checked };
}
function resolverHasExact(resolver, appRoot, target) {
  // Exact existence from the app root (a link may also climb into the workspace).
  if (fs.existsSync(path.join(appRoot, target))) return true;
  const ws = findWorkspace(appRoot);
  return !!ws && fs.existsSync(path.join(ws, target));
}

// ---------- 3. hook scripts: readers need writers ----------

// Files under ~/.claude that Claude Code itself creates and owns; a hook may read them with no writer in the app.
export const CLAUDE_OWNED_DEFAULT = ['settings.json', 'settings.local.json', '.claude.json', '.credentials.json', 'projects/', 'plugins/', 'sessions/', 'todos/', 'statsig/', 'ide/', 'shell-snapshots/'];

/** ~/.claude/<name> references in one hook script: [{ line, name, writes }]. `name` is the literal prefix up to the first variable. */
export function claudeFileRefs(text) {
  const out = [];
  text.split('\n').forEach((raw, i) => {
    if (/^\s*(\/\/|\*|#)/.test(raw)) return; // a comment mentioning a file is not a read
    const forms = [
      /(?:\$HOME|\$\{HOME\}|~)\/\.claude\/([^\s"'`)]+)/g,
      /['"]\.claude['"]\s*,\s*['"]([^'"]+)['"]/g,
    ];
    // The variable this line assigns the path to (shell `VAR=` or JS `const VAR =`), so a later
    // `>> "$VAR"` or `writeFileSync(VAR, ...)` counts as this script writing the file.
    const assigned = raw.match(/^\s*(?:(?:const|let|var)\s+)?([A-Za-z_]\w*)\s*=/)?.[1];
    for (const re of forms) {
      for (const m of raw.matchAll(re)) {
        // The name up to the first variable or string break: ".context-${SESSION_ID}" -> ".context-".
        const name = m[1].split(/[$"'`{]/)[0];
        if (!name) continue;
        const before = raw.slice(0, m.index);
        let writes = /(?:>>?|tee)\s*["']?$/.test(before)
          || /(?:writeFileSync|appendFileSync|writeFile|appendFile|mkdirSync|renameSync|createWriteStream)/.test(raw)
          || /\bmkdir\b/.test(before);
        if (!writes && assigned) {
          const v = assigned.replace(/[$]/g, '\\$');
          writes = new RegExp(String.raw`(?:>>?|tee)\s*"?\$\{?${v}\b|(?:writeFileSync|appendFileSync|writeFile|appendFile|renameSync|createWriteStream)\(\s*${v}\b`).test(text);
        }
        out.push({ line: i + 1, name, writes });
      }
    }
  });
  return out;
}

const WRITE_VERBS = /(writeFile|appendFile|writeSync|rename|createWriteStream|mkdir|outputFile|\.write\(|atomicWrite|writeJson|fs\.cp|copyFile)/i;

export function checkHooks({ appRoot = APP_ROOT, files = listFiles(appRoot), allowlist = loadAllowlist().entries.hooks ?? [], claudeOwned = CLAUDE_OWNED_DEFAULT } = {}) {
  const hookFiles = files.filter((f) => f.startsWith('desktop/hook-scripts/') && /\.(sh|js|mjs|cjs)$/.test(f));
  // Everything that could WRITE: non-test app source on both platforms, plus the other hook scripts.
  const writerFiles = files.filter((f) => /^(desktop\/src\/|app\/src\/|desktop\/hook-scripts\/)/.test(f) && /\.(ts|tsx|js|mjs|cjs|kt|java|sh)$/.test(f) && !/\.test\./.test(f));
  const writerText = new Map(writerFiles.map((f) => [f, safeRead(path.join(appRoot, f))]));
  const misses = [];
  let checked = 0;
  for (const rel of hookFiles) {
    const text = safeRead(path.join(appRoot, rel));
    const refs = claudeFileRefs(text);
    // Written by this script, or by a sibling hook script (statusline.sh writes the log the shared preamble rotates).
    const writtenHere = new Set(hookFiles.flatMap((f) => claudeFileRefs(safeRead(path.join(appRoot, f))).filter((r) => r.writes).map((r) => r.name)));
    for (const r of refs) {
      if (r.writes || writtenHere.has(r.name)) continue; // this script is the writer
      if (claudeOwned.some((o) => r.name === o || (o.endsWith('/') && r.name.startsWith(o)))) continue;
      checked++;
      const miss = { file: rel, line: r.line, token: r.name, kind: 'read' };
      // "topics/topic-" is written as files inside a folder: the folder's creation elsewhere counts too.
      const names = r.name.includes('/') ? [r.name, r.name.split('/')[0]] : [r.name];
      if (names.some((n) => writerSeen(writerText, n, rel))) continue;
      if (!allowed(allowlist, miss)) misses.push(miss);
    }
  }
  return { misses, skipped: 0, checked };
}
function safeRead(p) { try { return fs.readFileSync(p, 'utf8'); } catch { return ''; } }
// A mention that is not a comment AND sits near a write verb (same file, within 6 lines) — a lone reader in src does not count.
function writerSeen(writerText, name, exceptFile) {
  for (const [f, t] of writerText) {
    if (f === exceptFile) continue;
    const lines = t.split('\n');
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].includes(name) || /^\s*(\/\/|\*|#)/.test(lines[i])) continue;
      const win = lines.slice(Math.max(0, i - 6), i + 7).join('\n');
      if (WRITE_VERBS.test(win) || />\s*["']?\$?/.test(lines[i])) return true;
    }
  }
  return false;
}

// ---------- CLI ----------

export function runAll(which = 'all', opts = {}) {
  const appRoot = opts.appRoot ?? APP_ROOT;
  const files = listFiles(appRoot);
  const resolver = makeResolver({ appRoot, appFiles: files });
  resolver.__files = files;
  const { entries, errors } = loadAllowlist(opts.allowlistPath);
  const out = { errors, results: {} };
  if (which === 'all' || which === 'refs') out.results.refs = checkCommentRefs({ appRoot, resolver, allowlist: entries.refs });
  if (which === 'all' || which === 'links') out.results.links = checkMarkdown({ appRoot, resolver, files, allowlist: entries.links });
  if (which === 'all' || which === 'hooks') out.results.hooks = checkHooks({ appRoot, files, allowlist: entries.hooks });
  out.allowlistSize = Object.fromEntries(Object.entries(entries).map(([k, v]) => [k, v.length]));
  return out;
}

function main() {
  const args = process.argv.slice(2);
  const which = args.find((a) => !a.startsWith('--')) ?? 'all';
  const out = runAll(which);
  if (args.includes('--json')) { console.log(JSON.stringify(out, null, 2)); process.exit(0); }
  let bad = out.errors.length;
  for (const e of out.errors) console.log('FAIL ' + e);
  const label = { refs: 'comment references', links: 'markdown links/paths', hooks: 'hook-script reads with no writer' };
  for (const [k, r] of Object.entries(out.results)) {
    console.log(`${k}: ${r.misses.length} missing of ${r.checked} checked${r.skipped ? `, ${r.skipped} skipped (names another repo, the workspace, or history)` : ''}, allowlist ${out.allowlistSize[k] ?? 0}`);
    for (const m of r.misses) console.log(`  ${m.file}:${m.line}  ${m.token}  (${label[k]})`);
    bad += r.misses.length;
  }
  if (bad) console.log('hygiene: FAILED — fix the address, or (if it is deliberate) add it to desktop/scripts/hygiene-allowlist.json with a reason.');
  else console.log('hygiene: OK');
  process.exit(bad ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) main();
