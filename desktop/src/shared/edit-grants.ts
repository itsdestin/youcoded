// "Always allow" on a file edit: this one file, or every file directly in its folder. In shared/ so the card, main
// and the engine agree on "which folder" and "is this file directly in it".
//
// A folder rule covers Edit and Write of files DIRECTLY in the folder. Checks that run before any saved rule still
// apply (credential files denied, outside the project or via a link out asks, tools/protected-config.ts asks), so
// this only answers "is this path directly inside that folder".
import type { PermissionRule } from './permission-types';

type EditGrantScope = 'exact' | 'folder';

export interface EditGrantChoice {
  scope: EditGrantScope;
  label: string;
  limits: string;
}

/** Edit and Write travel together, or a folder grant would ask again at the first new file. */
const FILE_EDIT_TOOLS: readonly string[] = ['Edit', 'Write'];
export function isFileEditTool(tool: string | undefined): boolean {
  return tool !== undefined && FILE_EDIT_TOOLS.includes(permissionToolName(tool));
}

/** MakeDocument writes a file, so it is judged, asked about and remembered exactly as Write. */
export function permissionToolName(tool: string): string {
  return tool === 'MakeDocument' ? 'Write' : tool;
}

/** `a\b/./c.ts` → `a/b/c.ts`, absolute inside `cwd` made relative. null unless it is a plain file path inside the
 *  project. */
export function projectRelativePath(subject: string, cwd?: string): string | null {
  if (typeof subject !== 'string' || subject === '' || /[\u0000-\u001f]/.test(subject)) return null;
  let p = subject.replace(/\\/g, '/');
  if (p.endsWith('/')) return null;
  if (/^(?:[A-Za-z]:)?\//.test(p)) {
    if (!cwd) return null;
    const c = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
    if (!p.startsWith(c + '/')) return null;
    p = p.slice(c.length + 1);
  }
  const segments = p.split('/').filter((s) => s !== '' && s !== '.');
  if (segments.length === 0 || segments.some((s) => s === '..')) return null;
  return segments.join('/');
}

/** The folder a file sits directly in, project-relative: 'src/ui' or '.' for the project folder. null = not derivable. */
export function projectRelativeFolder(subject: string, cwd?: string): string | null {
  const rel = projectRelativePath(subject, cwd);
  if (rel === null) return null;
  const i = rel.lastIndexOf('/');
  return i === -1 ? '.' : rel.slice(0, i);
}

/** The engine's question for a `folder` rule: is this file directly in the saved folder? */
export function folderRuleCovers(pattern: string | undefined, subject: string, cwd?: string): boolean {
  return pattern !== undefined && projectRelativeFolder(subject, cwd) === pattern;
}

/** Edit/Write rules a "files in this folder" choice stores — or null when the folder cannot be derived. */
export function folderRulesFor(subject: string, cwd?: string): PermissionRule[] | null {
  const folder = projectRelativeFolder(subject, cwd);
  if (folder === null) return null;
  return FILE_EDIT_TOOLS.map((tool) => ({ tool, pattern: folder, action: 'allow', match: 'folder' }) as PermissionRule);
}

/** How the card names the folder: the typed folder as the assistant wrote it, or the project folder. */
function folderDisplay(subject: string): string {
  const p = subject.replace(/\\/g, '/');
  const i = p.lastIndexOf('/');
  if (i <= 0) return i === 0 ? '/' : 'the project folder';
  return p.slice(0, i);
}

const FOLDER_LIMITS =
  "Covers editing and creating files directly in this folder. Doesn't cover sub-folders, password and key files, or files outside this project.";
const FILE_LIMITS = "Only this file. A new file, or a different one, will ask again.";

/** The choices under "Always allow" on an edit, narrowest first. Empty when the path cannot be judged (then the
 *  single "Always allow" means this exact file). */
export function editGrantChoices(subject: string | undefined): EditGrantChoice[] {
  if (typeof subject !== 'string' || subject === '') return [];
  const folder = folderDisplay(subject);
  return [
    { scope: 'exact', label: 'Only this file', limits: FILE_LIMITS },
    { scope: 'folder', label: `Files in ${folder === 'the project folder' ? 'the project folder' : folder}`, limits: FOLDER_LIMITS },
  ];
}
