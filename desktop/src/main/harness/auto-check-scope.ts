// What Full auto still checks although Auto edit would allow it without asking.
// Type-only imports: scripts run this file directly with node (no build step).

const WRITERS = new Set(['Edit', 'Write', 'MakeDocument']);

// Folders whose contents run later or steer assistants.
const RUN_LATER_FOLDERS = new Set(['.git', '.husky', '.claude', '.youcoded', '.vscode']);

const RUN_LATER_FILES = new Set([
  '.mcp.json', '.npmrc', '.gitconfig', '.envrc', 'agents.md', 'agents.override.md', 'claude.md', 'claude.local.md',
  '.bashrc', '.bash_profile', '.bash_login', '.bash_logout', '.bash_aliases', '.profile', '.zshrc', '.zshenv', '.zprofile',
  '.zlogin', '.zlogout', '.kshrc', '.cshrc', '.tcshrc', '.login', '.logout', 'config.fish',
  'profile.ps1', 'microsoft.powershell_profile.ps1',
]);

const MAX_PLAIN_PATH = 100;
// A long host name can carry data out as well as a long path can.
const MAX_PLAIN_HOST = 80;
const PRIVATE_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home.arpa'];

function runsLater(filePath: string): boolean {
  // Windows drops trailing dots and spaces from a name, so `CLAUDE.md.` is CLAUDE.md.
  const parts = filePath.toLowerCase().split(/[\\/]+/).map((p) => p.replace(/[. ]+$/, '') || p);
  return parts.some((p) => RUN_LATER_FOLDERS.has(p)) || RUN_LATER_FILES.has(parts[parts.length - 1] ?? '');
}

/** An ordinary web address: nothing in it but a public site and a short path. */
function isPlainAddress(address: unknown): boolean {
  if (typeof address !== 'string') return false;
  const raw = address.trim();
  // The raw text too: URL() drops an empty `?`, `#` or `user@`.
  if (/[?#]/.test(raw) || /^[a-z]+:\/*[^/\\]*@/i.test(raw)) return false;
  let url: URL;
  try { url = new URL(raw); } catch { return false; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  const host = url.hostname.replace(/\.+$/, '');
  // URL() writes every IPv4 spelling as dotted numbers and IPv6 in brackets; a single label is a local machine.
  if (!host.includes('.') || host.startsWith('[') || /^[\d.]+$/.test(host)) return false;
  if (PRIVATE_SUFFIXES.some((s) => host.endsWith(s))) return false;
  return host.length <= MAX_PLAIN_HOST && url.pathname.length <= MAX_PLAIN_PATH;
}

const field = (input: unknown, name: string): unknown => (input as Record<string, unknown> | null | undefined)?.[name];

/** True = send it to the automatic check. `subject` is the tool's permission subject (WebFetch: only the
 *  site, so the full address comes from `input`). */
export function checkedDespiteAutoEdit(tool: string, subject: string | undefined, input: unknown): boolean {
  if (tool === 'Task') return subject?.startsWith('read-write') ?? false;
  if (tool === 'WebFetch') return !isPlainAddress(field(input, 'url'));
  if (!WRITERS.has(tool)) return false;
  const filePath = subject ?? field(input, 'file_path');
  return typeof filePath === 'string' && runsLater(filePath);
}
