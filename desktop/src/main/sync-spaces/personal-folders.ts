// What the app itself keeps in ~/YouCoded/Personal. Everything else there is the person's own and travels between their devices (mesh/files); the app's does not,
// because each has its own way across (chats, names, tags, projects, devices, Pages) or is this device's business.
// WHY a list of what is kept OUT: the person's files and folders have any name. A new app folder MUST be added here (tests/personal-folders-guard.test.ts).
export const APP_PERSONAL_FOLDERS = ['Conversations', 'ConversationNames', 'Tags', 'ProjectSync', 'Devices', 'Handoffs', 'Leases', 'Pages'] as const;

/** Folders only the app would name like this, and Pages: left out whole. (Pages is not lost: that whole folder, the person's own files in it too, is carried as a share of its own.) */
const WHOLE = ['ConversationNames', 'ProjectSync', 'Pages'] as const;
/** Names a person might well give a folder of their own. Only what has the app's own shape at the app's own place is left out; `#` is an id the app made (whatever follows it in that name). */
const SHAPES = ['Devices/#', 'Leases/#', 'Tags/tag_#', ...['claude', 'native'].flatMap((p) => [`Handoffs/${p}/#`, `Conversations/${p}/#`, `Conversations/${p}/transcripts/*/#`])];
/** Not watched for changes: left out whole, and the chats' folders, which are written at every turn. */
export const UNWATCHED_PERSONAL = [...WHOLE, 'Conversations/claude', 'Conversations/native'];

/** Hidden things at the top of Personal that the app, git or the operating system makes. Every other hidden file or folder is the person's own (a notes app's settings, say) and travels. */
export const APP_HIDDEN = ['.youcoded', '.git', '.DS_Store', '._*', '.directory', '.Trash', '.Trash-*', '.Trashes', '.Spotlight-V100', '.fseventsd', '.TemporaryItems', '.DocumentRevisions-V100'] as const;

// WHY folded: Windows and macOS see "tags", "Tags" and "Tags." as one folder, so another device could otherwise write into it under another spelling
const fold = (s: string): string => s.normalize('NFC').toLowerCase().replace(/[. ]+$/, '');
const HIDDEN = APP_HIDDEN.map(fold);
const APP = APP_PERSONAL_FOLDERS.map(fold);
const HEX = '[0-9a-fA-F]';
const ID = [8, 4, 4, 4, 12].map((n) => HEX.repeat(n)).join('-');
const SHAPE_RULES = SHAPES.map((shape) => new RegExp(`^${fold(shape).split('/').map((s) => (s.endsWith('#') ? `${s.slice(0, -1)}${ID}[^/]*` : s === '*' ? '[^/]+' : s)).join('/')}(/|$)`));

/** Is this path (relative to Personal, forward slashes) the app's or the operating system's own? */
export function isAppPersonalPath(rel: string): boolean {
  const parts = rel.split('/').map(fold);
  const first = parts[0];
  if (HIDDEN.some((h) => (h.endsWith('*') ? first.startsWith(h.slice(0, -1)) : first === h))) return true;
  // Windows' short name for a long folder name (a leading dot is dropped from it)
  const short = /^(.{1,6})~\d+$/.exec(first)?.[1];
  const long = short === undefined ? undefined : [...APP, 'youcoded.'].find((a) => a.length > 8 && a.startsWith(short));
  if (long === 'youcoded.') return true;
  parts[0] = long ?? first;
  return WHOLE.some((w) => fold(w) === parts[0]) || SHAPE_RULES.some((r) => r.test(parts.join('/')));
}

/** The same rule as lines for a history's private ignore list (never the person's own `.gitignore`), in any letter case. */
export function personalExcludeLines(): string[] {
  const anyCase = (s: string): string => [...s].map((c) => (/[a-z]/i.test(c) ? `[${c.toUpperCase()}${c.toLowerCase()}]` : c)).join('');
  return [...APP_HIDDEN, ...WHOLE].map((f) => `/${anyCase(f)}`)
    .concat(SHAPES.map((shape) => `/${shape.split('/').map((s) => (s.endsWith('#') ? `${anyCase(s.slice(0, -1))}${ID}*` : s === '*' ? s : anyCase(s))).join('/')}`));
}
