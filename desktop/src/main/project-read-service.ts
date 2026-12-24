// The Project View's read channels, one body for the Electron handler and the remote `case`. The write
// (project:write-context-file) stays on the desktop's transport: no editing over remote.
import { listProjectConversations } from './project-conversations';
import { getRepoInfo } from './project-repo';
import { listContext, readContextFile } from './project-context';

export async function listConversations(projectPath: string, visit = false) {
  return { ok: true, conversations: await listProjectConversations(projectPath, visit) };
}

export async function repoInfo(projectPath: string) {
  return { ok: true, ...(await getRepoInfo(projectPath)) };
}

export async function listContextFiles(projectPath: string, opts?: { refusePrivate?: boolean }) {
  return { ok: true, groups: await listContext(projectPath, opts) };
}

/** Allow-listed to the discovered context set — project-context.ts refuses anything else. */
export function readContext(projectPath: string, absolutePath: string) {
  return readContextFile(projectPath, absolutePath);
}
