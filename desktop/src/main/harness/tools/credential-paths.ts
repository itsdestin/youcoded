// Pure-credential files the native file tools must never read, beyond what
// editable-path-policy.ts already denies (.ssh/.gnupg/.aws/dotenv etc.).
//
// SEPARATE from its SENSITIVE_* set on purpose: that set also blocks the file
// VIEWER, and you must still be able to open your own .git-credentials there.
//
// Only real secret files, so a deny rarely costs a real task; shell history is off
// this list. Matching is case-insensitive and mostly anchored to home, so a
// project file that shares a basename is unaffected.

import { ANY_ENV_FILE, ANY_ENV_TEMPLATE, DOTENV_TEMPLATE } from '../../../shared/artifacts/editable-path-policy';

/** exact home-relative paths (lowercase). */
const HOME_FILES = [
  '.git-credentials',
  '.docker/config.json',
  '.gem/credentials',
  '.config/hub',
  '.claude.json',              // hand-written MCP entries may hold keys
  '.cargo/credentials',
  '.cargo/credentials.toml',
  '.terraform.d/credentials.tfrc.json',
  '.pgpass',
  '.git-credentials-store',
  '.config/git/credentials',
];

/** home-relative directory prefixes (lowercase) whose whole subtree is secret. */
const HOME_DIR_PREFIXES = [
  '.config/gcloud/',
  '.local/share/keyrings/',
  '.password-store/',
  'library/keychains/',                       // macOS
  'appdata/roaming/microsoft/credentials/',   // Windows DPAPI
  'appdata/local/microsoft/credentials/',
  'appdata/roaming/microsoft/protect/',
];

/** Browser profile roots; a credential DB counts only inside one. */
const BROWSER_ROOTS = [
  '.config/google-chrome/', '.config/chromium/', '.config/microsoft-edge/',
  '.config/brave-browser/', '.config/vivaldi/', '.config/opera/',
  '.mozilla/firefox/', '.thunderbird/',
  'library/application support/google/chrome/', 'library/application support/chromium/',
  'library/application support/firefox/', 'library/application support/bravesoftware/',
  'library/application support/microsoft edge/',
  'appdata/local/google/chrome/user data/', 'appdata/local/chromium/user data/',
  'appdata/local/microsoft/edge/user data/', 'appdata/roaming/mozilla/firefox/',
  'appdata/roaming/thunderbird/',
];
const BROWSER_CRED_BASENAMES = new Set([
  'login data', 'cookies', 'web data', 'logins.json', 'key3.db', 'key4.db',
  'cookies.sqlite', 'signons.sqlite',
]);

/** YouCoded's own secret files, matched by basename only UNDER HOME (where userData
 *  lives on every platform), so project fixtures stay readable. ONE list, spread
 *  into the phone list, so the two doors cannot drift. */
export const APP_SECRET_BASENAMES: readonly string[] = [
  'native-secrets.json', 'chatgpt-account.json', '.claude.json', '.remote-tokens.json',
  'github-token.json', 'marketplace-auth.json', 'search-providers.json', 'page-connections.json',
  // Saved connection keys: the running app hands them to whoever holds this token or runs this script.
  'youcoded-key-handout.json', 'youcoded-key-helper.cjs',
];
const HOME_BASENAMES = new Set(APP_SECRET_BASENAMES);

/** Remote-access password hash and paired devices, with an optional `.<profile>` suffix (remote-paths.ts). */
const APP_SECRET_PATTERNS: readonly RegExp[] = [/^youcoded-remote(\.[^./]+)?\.json$/, /^\.remote-devices(\.[^./]+)?\.json$/];

/** Refused WHEREVER they sit: .npmrc/.pypirc and the like carry tokens that a
 *  prompt-injected assistant could send out. */
const SECRET_ANYWHERE_BASENAMES: readonly string[] = [
  '.git-credentials', '.git-credentials-store', '.netrc', '_netrc', '.npmrc', '.pypirc', '.pgpass', '.vault-token',
];
/** Private-key names by prefix (id_rsa, id_rsa_work, id_rsa.bak…), but never the matching PUBLIC key (`.pub`). */
const KEY_NAME_PREFIXES: readonly string[] = ['id_rsa', 'id_ed25519', 'id_ecdsa', 'id_dsa'];
/** Key and certificate bundles. (`.key` is left to the phone list: Apple Keynote files share it.) */
const ASSISTANT_KEY_EXTENSIONS = ['.pem', '.p12', '.pfx', '.kdbx'];

/** The same lists, for judging what a wildcard in a command could stand for (bash-secret-paths.ts). Home-relative unless said otherwise. */
export const CREDENTIAL_PLACES = {
  homePaths: [...HOME_FILES, ...HOME_DIR_PREFIXES, ...BROWSER_ROOTS].map((p) => p.replace(/\/$/, '')),
  browserRoots: BROWSER_ROOTS,
  browserNames: [...BROWSER_CRED_BASENAMES],
  /** Secret in any folder. */
  names: SECRET_ANYWHERE_BASENAMES,
  keyNames: KEY_NAME_PREFIXES,
  keyEndings: ASSISTANT_KEY_EXTENSIONS,
  /** The app's own secret files, in the folders it keeps them in. */
  appPaths: ['.config/youcoded', 'library/application support/youcoded', 'appdata/roaming/youcoded', '.claude']
    .flatMap((dir) => [...APP_SECRET_BASENAMES, 'youcoded-remote.json', '.remote-devices.json'].map((name) => `${dir}/${name}`)),
  appNames: [...APP_SECRET_BASENAMES, 'youcoded-remote.json', '.remote-devices.json'],
} as const;

/**
 * True when `canonical` (a canonicalize()'d absolute path — forward slashes,
 * `..` resolved) is a pure-credential file. `home` is the same-canonicalized
 * home directory.
 */
export function isCredentialPath(canonical: string, home: string): boolean {
  const c = canonical.toLowerCase();
  const h = home.toLowerCase().replace(/\/$/, '');
  const base = c.slice(c.lastIndexOf('/') + 1);

  // Before the home anchor on purpose.
  if (SECRET_ANYWHERE_BASENAMES.includes(base)) return true;
  if (!base.endsWith('.pub') && KEY_NAME_PREFIXES.some((k) => base.startsWith(k))) return true;
  if (ASSISTANT_KEY_EXTENSIONS.some((ext) => base.endsWith(ext))) return true;

  if (!c.startsWith(h + '/')) return false;
  const rel = c.slice(h.length + 1);

  if (HOME_BASENAMES.has(base)) return true;
  if (APP_SECRET_PATTERNS.some((re) => re.test(base))) return true;
  if (HOME_FILES.includes(rel)) return true;
  if (HOME_DIR_PREFIXES.some((p) => rel.startsWith(p))) return true;
  if (BROWSER_CRED_BASENAMES.has(base) && BROWSER_ROOTS.some((r) => rel.startsWith(r))) return true;
  return false;
}

// ── PHONE read deny list ─────────────────────────────────────────────────────────────────────────────
// The ONE list every phone file read consults (main/phone-read-deny.ts): a paired
// phone must not read tokens, keys or the remote password hash.
// Extends isCredentialPath with names matched ANYWHERE; app secret files and key
// names are shared with the assistant. The phone alone also refuses `.git/`, shell
// histories, `.gitconfig`, `*.key`.
// `.env` files are refused to a phone too; at the computer they still open and edit.
// Compared lowercase on the RESOLVED path, so symlinks, `..` and case can't dodge.

/** Directory names whose whole subtree a phone never reads, at any depth. */
const PHONE_DENY_SEGMENTS = new Set(['.git', '.ssh', '.gnupg', '.aws', '.azure', '.kube']);

/** File names a phone never reads, at any depth. */
const PHONE_DENY_BASENAMES = new Set([
  ...SECRET_ANYWHERE_BASENAMES, '.credentials.json',
  '.gitconfig', 'rclone.conf',
  // Shell and REPL histories (they hold typed passwords and tokens).
  '.bash_history', '.zsh_history', '.sh_history', 'fish_history', '.python_history', '.node_repl_history',
  '.psql_history', '.mysql_history', '.sqlite_history', '.irb_history',
  // The app's own secret files.
  ...APP_SECRET_BASENAMES,
]);

/** Private-key names by prefix (id_rsa, id_rsa_work, id_rsa.bak…), but never the matching PUBLIC key (`.pub`). */
const PHONE_DENY_KEY_PREFIXES = KEY_NAME_PREFIXES;

/** Paths under these (any depth) are refused: tool configs that carry a login. */
const PHONE_DENY_SUBPATHS = ['/.config/gh/', '/.docker/config.json', '/.kube/config'];

/** Extensions of key and certificate bundles. */
const PHONE_DENY_EXTENSIONS = ['.pem', '.key', '.p12', '.pfx', '.kdbx'];

const PHONE_DENY_PATTERNS = APP_SECRET_PATTERNS;

/** Private files by name or folder, shared with the assistant's "may run without asking" check (readonly-guard.ts), which
 *  also judges SEARCH WORDS as if they were paths: a broad name here (`*.env`) makes `grep process.env` ask. Names only a
 *  phone must be refused go in isPhoneDeniedPath. Both arguments are canonicalize()'d, `canonical` absolute. */
export function isPrivatePath(canonical: string, home: string): boolean {
  if (isCredentialPath(canonical, home)) return true;
  const c = canonical.toLowerCase();
  const parts = c.split('/');
  const base = parts[parts.length - 1] ?? '';
  if (parts.some((seg) => PHONE_DENY_SEGMENTS.has(seg))) return true;
  if (PHONE_DENY_BASENAMES.has(base)) return true;
  if (!base.endsWith('.pub') && PHONE_DENY_KEY_PREFIXES.some((k) => base.startsWith(k))) return true;
  if (PHONE_DENY_EXTENSIONS.some((ext) => base.endsWith(ext))) return true;
  if (PHONE_DENY_PATTERNS.some((re) => re.test(base))) return true;
  return PHONE_DENY_SUBPATHS.some((sub) => c.includes(sub));
}

// ── What a phone alone is refused, on top of isPrivatePath ──
/** The app's own data folder (any `youcoded-<profile>` too): sign-ins, cookies and page storage under names no list can keep up with. */
const APP_DATA_FOLDER = /^(?:\.config|library\/application support|appdata\/(?:roaming|local))\/youcoded[^/]*(?:\/|$)/;
/** What a chat shows from inside it. */
const APP_DATA_SHOWN = /^(?:\.config|library\/application support|appdata\/(?:roaming|local))\/youcoded[^/]*\/(?:no folder|image-cache|queue-files|mesh\/side\/files\/[0-9a-f]{40}\/att)(?:\/|$)/;
/** Where programs keep their own data; a browser's sign-in files count under any of them, listed browser or not. */
const PROGRAM_DATA = /^(?:\.config|\.var\/app|snap|\.mozilla|library\/application support|appdata)\//;
/** Password and private-message apps, by their folder there (`Signal`, `com.slack.Slack`); a project of the same name is unaffected. */
const PRIVATE_APP = /(?:^|\.)(?:1password|keepassxc|bitwarden|signal|slack|discord)(?: desktop| cli)?$/;
/** Leftover and backup copies: `marketplace-auth.json.2403.tmp`, `.claude.json.backup`. */
const PHONE_DENY_COPIES = [...APP_SECRET_BASENAMES, '.credentials.json', 'youcoded-remote.json', '.remote-devices.json'].map((b) => `${b}.`);
/** Saved passwords and sign-ins, whichever program's folder they sit in. */
const PHONE_ONLY_BASENAMES = new Set([
  'logins.json', 'key3.db', 'key4.db', 'signons.sqlite', 'cookies.sqlite', 'login data', 'oauth_creds.json',
  '.s3cfg', '.my.cnf', 'wallet.dat',
]);
const PHONE_ONLY_EXTENSIONS = ['.kdb', '.kwl', '.jks', '.keystore', '.ppk', '.ovpn', '.gpg', '.asc'];
const PHONE_ONLY_FOLDERS = ['/share/kwalletd/', '/.wrangler/config/'];
const PHONE_ONLY_FILES = [
  '/.codex/auth.json', '/opencode/auth.json', '/.cache/huggingface/token', '/.cache/huggingface/stored_tokens', '/.huggingface/token',
  '/doctl/config.yaml', '/.config/netlify/config.json', '/.netlify/config.json', '/preferences/netlify/config.json', '/sops/age/keys.txt',
];
const PHONE_ONLY_PATTERNS = [
  // Password exports: `Chrome Passwords.csv`, `passwords (1).csv`, `bitwarden_export_2026.json`.
  /(?:^password|(?:^|[ _-])passwords)(?: ?\(\d+\))?\.(?:csv|txt|json)$/, /^bitwarden[_-].*export.*\.(?:json|csv|zip)$/,
  /^secrets?\.(?:json|ya?ml|toml)$/, /^client_secret.*\.json$/, /^service[-_]account.*\.json$/,
  // Apple's sign-in keys; other .p8 files are not keys.
  /^(?:authkey|subscriptionkey)_.*\.p8$/,
];
/** `id_rsa.bak`, `.netrc.old`, `.ssh.bak/config`: a copy is as private as what it copies. */
const COPY_ENDING = /(?:[.](?:bak|backup|old|orig|save|swp|tmp|copy|\d+)|~)$/i;

/** True when a phone must be refused this file; same arguments as isPrivatePath. */
export function isPhoneDeniedPath(canonical: string, home: string): boolean {
  // WHY: a kept copy of an attached file cannot start with a dot (mesh side-files/list.ts), so `.env` is kept as `_env`
  const kept = /\/mesh\/side\/files\/[0-9a-f]{40}\/att\/(?:[^/]+\/){2}_([^/]*)$/.exec(canonical);
  if (kept && isPhoneDeniedPath(`${home.replace(/\/$/, '')}/.${kept[1]}`, home)) return true;
  const original = canonical.split('/').map((seg) => seg.replace(COPY_ENDING, '') || seg).join('/');
  if (original !== canonical && isPhoneDeniedPath(original, home)) return true;
  if (isPrivatePath(canonical, home)) return true;
  const c = canonical.toLowerCase();
  const parts = c.split('/');
  const base = parts[parts.length - 1] ?? '';
  if (ANY_ENV_FILE.test(base) && !DOTENV_TEMPLATE.test(base) && !ANY_ENV_TEMPLATE.test(base)) return true;
  if (PHONE_ONLY_BASENAMES.has(base) || PHONE_ONLY_EXTENSIONS.some((ext) => base.endsWith(ext))) return true;
  if (PHONE_ONLY_PATTERNS.some((re) => re.test(base))) return true;
  if (PHONE_DENY_COPIES.some((start) => base.startsWith(start))) return true;
  // A running program's environment holds its keys.
  if (c.startsWith('/proc/')) return true;
  const h = home.toLowerCase().replace(/\/$/, '');
  if (c.startsWith(`${h}/`)) {
    const rel = c.slice(h.length + 1);
    if (APP_DATA_FOLDER.test(rel) && !APP_DATA_SHOWN.test(rel)) return true;
    if (PROGRAM_DATA.test(rel) && (BROWSER_CRED_BASENAMES.has(base) || parts.includes('local storage') || parts.some((seg) => PRIVATE_APP.test(seg)))) return true;
  }
  return PHONE_ONLY_FOLDERS.some((dir) => c.includes(dir)) || PHONE_ONLY_FILES.some((file) => c.endsWith(file));
}

/** ripgrep exclusions that spare a phone's search most refused files; read-service.ts judges every hit by the full list. */
export const PHONE_DENY_SEARCH_GLOBS: readonly string[] = [
  ...[...PHONE_DENY_SEGMENTS].map((seg) => `!${seg}`),
  ...[...PHONE_DENY_BASENAMES].map((b) => `!${b}`),
  ...PHONE_DENY_EXTENSIONS.map((ext) => `!*${ext}`),
  // Also skips public .pub keys, which is harmless.
  ...PHONE_DENY_KEY_PREFIXES.map((k) => `!${k}*`),
  ...PHONE_DENY_SUBPATHS.map((sub) => `!**${sub}${sub.endsWith('/') ? '**' : ''}`),
  '!youcoded-remote*.json', '!.remote-devices*.json',
  ...PHONE_DENY_COPIES.map((start) => `!${start}*`),
];

/**
 * ripgrep exclusions so a `--hidden` search from a parent folder cannot read these
 * credential files. Pushed AFTER any caller glob (last match wins), so an
 * inclusion glob cannot re-add them.
 */
export const CREDENTIAL_EXCLUDE_GLOBS: readonly string[] = [
  // The editable-path-policy sensitive segments.
  '!**/.ssh/**', '!**/.gnupg/**', '!**/.aws/**', '!**/.azure/**', '!**/.kube/**',
  '!**/.netrc', '!**/_netrc', '!**/.credentials.json', '!**/.config/gh/**',
  '!**/.env', '!**/.env.*', '!**/.envrc',
  // The credential files and dirs above.
  '!**/.git-credentials', '!**/.git-credentials-store', '!**/.docker/config.json',
  '!**/.gem/credentials', '!**/.config/hub', '!**/.claude.json', '!**/.pgpass',
  '!**/.cargo/credentials', '!**/.cargo/credentials.toml',
  '!**/.terraform.d/credentials.tfrc.json', '!**/.config/git/credentials',
  '!**/.config/gcloud/**', '!**/.local/share/keyrings/**', '!**/.password-store/**',
  '!**/Keychains/**', '!**/native-secrets.json', '!**/chatgpt-account.json',
  '!**/logins.json', '!**/key4.db', '!**/key3.db', '!**/signons.sqlite',
  // Shared with the phone door.
  ...APP_SECRET_BASENAMES.map((b) => `!**/${b}`),
  '!**/youcoded-remote*.json', '!**/.remote-devices*.json',
  ...SECRET_ANYWHERE_BASENAMES.map((b) => `!**/${b}`),
  ...KEY_NAME_PREFIXES.map((k) => `!**/${k}*`),
  ...ASSISTANT_KEY_EXTENSIONS.map((ext) => `!**/*${ext}`),
];

// `grep -r`/`rg` run unasked in Bash and print contents, and cannot take the
// exclusion list. So ask whether the Grep tool would have skipped any file there,
// from the SAME CREDENTIAL_EXCLUDE_GLOBS.
const EXCLUDE_PATTERNS: RegExp[] = CREDENTIAL_EXCLUDE_GLOBS.filter((g) => g.startsWith('!')).map((g) => {
  const body = g.slice(1);
  let rx = '';
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '*' && body[i + 1] === '*') {
      i++;
      if (body[i + 1] === '/') { i++; rx += '(?:.*/)?'; } else rx += '.*';
    } else if (ch === '*') rx += '[^/]*';
    else rx += ch.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`(?:^|/)${rx}$`, 'i');
});

/** True when the Grep tool would refuse to search this path (a slash-separated path, relative or absolute). */
export function isSearchExcludedPath(p: string): boolean {
  const norm = p.replace(/\\/g, '/');
  return EXCLUDE_PATTERNS.some((rx) => rx.test(norm));
}
