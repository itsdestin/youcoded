// What the app itself keeps in ~/YouCoded/Personal. Everything else there is the person's own and travels between their devices (mesh/files); these do not,
// because each has its own way across (chats, names, tags, projects, devices, Pages) or is this device's business.
// WHY a list of what is kept OUT: the person's files and folders have any name. A new app folder MUST be added here (tests/personal-folders-guard.test.ts).
export const APP_PERSONAL_FOLDERS = ['Conversations', 'ConversationNames', 'Tags', 'ProjectSync', 'Devices', 'Handoffs', 'Leases', 'Pages'] as const;

// WHY folded: Windows and macOS see "tags", "Tags" and "Tags." as one folder, so another device could otherwise write into it under another spelling
const fold = (s: string): string => s.normalize('NFC').toLowerCase().replace(/[. ]+$/, '');
const APP = APP_PERSONAL_FOLDERS.map(fold);

/** Is this path (relative to Personal, forward slashes) the app's own? Hidden entries count, except the person's `.gitignore`. */
export function isAppPersonalPath(rel: string): boolean {
  const first = rel.split('/')[0];
  if (first === '.gitignore') return false;
  if (first.startsWith('.')) return true;
  const short = /^(.{1,6})~\d+$/.exec(fold(first))?.[1];   // Windows' short name for a long folder name
  return APP.includes(fold(first)) || (short !== undefined && APP.some((a) => a.length > 8 && a.startsWith(short)));
}

/** The same rule as lines for a history's private ignore list (never the person's own `.gitignore`), in any letter case. */
export function personalExcludeLines(): string[] {
  const anyCase = (s: string): string => [...s].map((c) => (/[a-z]/i.test(c) ? `[${c.toUpperCase()}${c.toLowerCase()}]` : c)).join('');
  return ['/.*', '!/.gitignore', ...APP_PERSONAL_FOLDERS.map((f) => `/${anyCase(f)}`)];
}
