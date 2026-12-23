// What Full auto still checks although Auto edit would allow it without asking.
// Type-only imports: scripts run this file directly with node (no build step).

const WRITERS = new Set(['Edit', 'Write', 'MakeDocument']);

// Folders whose contents run later or steer assistants.
const RUN_LATER_FOLDERS = new Set(['.git', '.husky', '.claude', '.youcoded', '.vscode', '.cursor', '.opencode', '.devcontainer', '.ssh', 'launchagents', 'launchdaemons']);
const RUN_LATER_PAIRS = ['.config/autostart', '.config/systemd', 'fish/conf.d', '.local/bin', 'programs/startup', 'plasma-workspace/env'];

const RUN_LATER_FILES = new Set([
  '.mcp.json', '.npmrc', '.gitconfig', '.envrc', 'agents.md', 'agents.override.md', 'claude.md', 'claude.local.md',
  '.bashrc', '.bash_profile', '.bash_login', '.bash_logout', '.bash_aliases', '.profile', '.zshrc', '.zshenv', '.zprofile',
  '.zlogin', '.zlogout', '.kshrc', '.cshrc', '.tcshrc', '.login', '.logout', 'config.fish',
  'profile.ps1', 'microsoft.powershell_profile.ps1', '.xprofile', '.xinitrc', '.xsession', '.pam_environment', 'gemini.md', 'opencode.json', '.gitattributes',
]);

const MAX_PLAIN_PATH = 100;
// A long host name can carry data out as well as a long path can.
const MAX_PLAIN_HOST = 80;
const PRIVATE_SUFFIXES = ['.localhost', '.local', '.internal', '.lan', '.home.arpa'];

function runsLater(filePath: string, cwd = ''): boolean {
  // Windows reads `CLAUDE.md.` and `CLAUDE.md::$DATA` as CLAUDE.md.
  const split = (p: string) => p.toLowerCase().split(/[\\/]+/).map((x) => x.replace(/::\$data$/, '').replace(/[. ]+$/, '') || x);
  const parts = split(filePath);
  const name = parts[parts.length - 1] ?? '';
  // The chat's folder counts only for the pairs: a project kept under one of the single names is not all of it.
  const full = `/${(/^([\\/]|[a-z]:)/i.test(filePath) ? parts : [...split(cwd), ...parts]).join('/')}/`;
  return parts.some((p) => RUN_LATER_FOLDERS.has(p)) || RUN_LATER_FILES.has(name)
    || RUN_LATER_PAIRS.some((pair) => full.includes(`/${pair}/`))
    // A short Windows name (CLAUDE~1.MD) hides which file it is.
    || /^[^.~]{1,6}~\d(\.[^.]{0,3})?$/.test(name);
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
export function checkedDespiteAutoEdit(tool: string, subject: string | undefined, input: unknown, cwd?: string): boolean {
  if (tool === 'Task') return subject?.startsWith('read-write') ?? false;
  if (tool === 'WebFetch') return !isPlainAddress(field(input, 'url'));
  // The browser's own asks stay; this only adds a look at an address that could carry data. Bare domains get https.
  if (tool === 'BrowserNavigate') {
    const url = field(input, 'url');
    return typeof url === 'string' && !isPlainAddress(/^[a-z][a-z0-9+.-]*:/i.test(url.trim()) ? url : `https://${url.trim()}`);
  }
  if (!WRITERS.has(tool)) return false;
  const filePath = subject ?? field(input, 'file_path');
  return typeof filePath === 'string' && runsLater(filePath, cwd);
}
