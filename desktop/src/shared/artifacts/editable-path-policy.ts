// THE security boundary for artifact writes. main only checks path traversal beyond this, and without it code editing
// would expose .git/hooks and .claude hooks (command execution), .env secrets, and the .youcoded sidecar (whose
// absolutePath field turns an in-root write into an arbitrary out-of-root write).
//
// main ENFORCES it; the renderer only mirrors it to hide Edit and to ask before an action main would refuse.
//
// Callers pass a CANONICAL path of the RESOLVED target (after fs.realpath), so symlinks and Windows case tricks cannot
// dodge a segment match. Pure module; the fixture editable-path-policy-cases.json pins its verdicts.

export type EditTier = 'free' | 'needs-confirm' | 'denied';

/** Directory segments refused for READS anywhere in the path, even inside an allowed project root. Shared with
 * artifacts:read-binary (which also refuses dotenv; see protectedReadPath). */
export const SENSITIVE_SEGMENTS = new Set(['.ssh', '.gnupg', '.aws', '.azure', '.kube']);

/** Basenames refused outright (credential stores). */
export const SENSITIVE_BASENAMES = new Set(['.netrc', '_netrc', '.credentials.json']);

/** `.config/gh` holds the GitHub OAuth token (hosts.yml). */
export const SENSITIVE_SUBPATHS = ['/.config/gh/'];

/** True for `.env`, `.env.<suffix>`, and direnv `.envrc` — but NOT unrelated
 * names that merely start with the letters (e.g. `.environment`). */
export function isDotenvBasename(base: string): boolean {
  return base === '.env' || base === '.envrc' || base.startsWith('.env.');
}

/** `.env.example` and the like: a form to fill in, holding no secret. */
export const DOTENV_TEMPLATE = /^\.env(rc)?(\..+)?\.(example|sample|template|dist|tpl)$/i;
/** Env files by any common name: `.env-local`, `prod.env`. */
export const ANY_ENV_FILE = /^\.env(rc)?([._-].*)?$|\.env$/i;
export const ANY_ENV_TEMPLATE = /^(example|sample|template)\.env$|[._-](example|sample|template)\.env$|^\.env[._-](example|sample|template)$/i;

// Never editable: .git/hooks + .git/config run code; .youcoded is the sidecar whose absolutePath the tracked save
// trusts. Matches a `.git` FILE too (worktree).
const DENIED_SEGMENTS = new Set(['.git', '.youcoded']);

// Editable behind an explicit confirm: legitimate flows exist (your own rules, an API key in .env), but .claude
// settings/hooks run commands, dotenv holds secrets and direnv executes .envrc.
const CONFIRM_SEGMENTS = new Set(['.claude']);

function splitCanonical(canonicalPath: string): { parts: string[]; base: string } {
  // WHY lowercase: on Windows/macOS `.GIT/hooks` or `.SSH/id_rsa` is the same folder, and realpath keeps the
  // caller's capitals.
  const parts = canonicalPath.toLowerCase().split('/');
  return { parts, base: parts[parts.length - 1] ?? '' };
}

/**
 * The per-path write policy. Precedence: denied > needs-confirm > free, so
 * e.g. ~/.claude/CLAUDE.md is needs-confirm (global agent memory) while a
 * project CLAUDE.md is free (editing it is the product pitch).
 */
export function editTier(canonicalPath: string): EditTier {
  const { parts, base } = splitCanonical(canonicalPath);
  if (parts.some((seg) => DENIED_SEGMENTS.has(seg))) return 'denied';
  if (parts.some((seg) => SENSITIVE_SEGMENTS.has(seg))) return 'denied';
  if (SENSITIVE_BASENAMES.has(base)) return 'denied';
  if (SENSITIVE_SUBPATHS.some((sub) => canonicalPath.toLowerCase().includes(sub))) return 'denied';
  if (parts.some((seg) => CONFIRM_SEGMENTS.has(seg))) return 'needs-confirm';
  if (isDotenvBasename(base)) return 'needs-confirm';
  return 'free';
}

/**
 * Paths artifacts:get refuses to READ: the sensitive set MINUS dotenv. Deliberate: the agent's tools are denied
 * dotenv, so the pane is the HUMAN escape hatch (a .env edit needs get to serve its content).
 */
export function protectedReadPath(canonicalPath: string): boolean {
  const { parts, base } = splitCanonical(canonicalPath);
  if (parts.some((seg) => SENSITIVE_SEGMENTS.has(seg))) return true;
  if (SENSITIVE_BASENAMES.has(base)) return true;
  return SENSITIVE_SUBPATHS.some((sub) => canonicalPath.toLowerCase().includes(sub));
}

/**
 * Credential and history files that a RECORDED path (a file the assistant wrote through `../`,
 * write-authorization.ts judgeRelativeRecord) may never be trusted to name, on top of what editTier refuses.
 *
 * WHY not widen SENSITIVE_*: that also drives the file VIEWER, kept narrow so you can open your own .npmrc by
 * clicking it; a planted `../` record is one nobody chose. Overlaps harness/tools/credential-paths.ts, which is
 * home-anchored while this matches anywhere. Pinned by the fixture's `recordPrivate` field.
 */
const RECORD_PRIVATE_BASENAMES = new Set([
  '.git-credentials', '.git-credentials-store', '.npmrc', '.pypirc', '.pgpass', '.claude.json',
  '.bash_history', '.zsh_history', '.sh_history', '.history', 'fish_history', '.python_history',
  '.node_repl_history', '.psql_history', '.mysql_history', '.sqlite_history', '.irb_history', '.lesshst',
]);
const RECORD_PRIVATE_SUBPATHS = [
  '/.docker/config.json', '/.config/gcloud/', '/keyrings/', '/.password-store/',
  '/.cargo/credentials', '/.gem/credentials', '/.config/hub', '/.config/git/credentials',
  '/.terraform.d/credentials.tfrc.json', '/library/keychains/',
];

export function privateForRecordTrust(canonicalPath: string): boolean {
  // Lowercase BEFORE editTier too: its names are case-sensitive, and on a case-insensitive disk `.SSH/id_rsa` IS the key.
  const lower = canonicalPath.toLowerCase();
  if (editTier(lower) !== 'free') return true;
  const base = lower.split('/').pop() ?? '';
  if (RECORD_PRIVATE_BASENAMES.has(base)) return true;
  return RECORD_PRIVATE_SUBPATHS.some((sub) => lower.includes(sub) || lower.endsWith(sub.replace(/\/$/, '')));
}

/** How much of a text file is served on the FIRST read (a multi-MB read blocks main, IPC and the highlighter).
 * Not a wall: above it the file opens read-only showing this much, with the rest a click away. */
export const EDIT_MAX_BYTES = 3 * 1024 * 1024;

/** Ceiling on "Load the whole file"; past this the renderer blocks long enough to feel frozen. A starting value, not a measurement. */
export const FULL_READ_MAX_BYTES = 4 * EDIT_MAX_BYTES;

/** Ceiling for artifacts:read-binary (base64 inflates 33% over IPC/WS). Governs images, PDFs and Office docs;
 * EDIT_MAX_BYTES governs only the text editor. */
export const READ_BINARY_MAX_BYTES = 50 * 1024 * 1024;

/** git-style binary sniff: a NUL byte in the head slice means not-text. The
 * caller passes at most the first 8KB — do not read whole files to decide. */
export function looksBinary(head: Uint8Array): boolean {
  const n = Math.min(head.length, 8192);
  for (let i = 0; i < n; i++) {
    if (head[i] === 0) return true;
  }
  return false;
}
