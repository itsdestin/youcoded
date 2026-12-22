import fs from 'fs';
import { listPastSessions } from './session-browser';
import { ccProjectSlug } from './slug-encoding';
import type { PastSession } from '../shared/types';

// One project's past sessions, matched by the slug CC uses for its folder.
export async function listProjectConversations(projectPath: string): Promise<PastSession[]> {
  // CC slugs realpath(cwd) and falls back to the raw path; a symlinked project must match the same way.
  let resolved: string;
  try { resolved = fs.realpathSync.native(projectPath); } catch { resolved = projectPath; }
  const slug = ccProjectSlug(resolved);
  const all = await listPastSessions();
  return all.filter((s) => s.projectSlug === slug);
}
