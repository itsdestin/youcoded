import fs from 'fs';
import { pastChatsByProject } from './mesh-lists';
import { ccProjectSlug, nativeStoreSlug } from './slug-encoding';
import type { PastSession } from '../shared/types';

/** Every `projectSlug` one project's chats can carry: Claude Code's and the app's own store name
 *  folders differently. */
export async function projectChatSlugs(projectPath: string): Promise<Set<string>> {
  // CC slugs realpath(cwd) and falls back to the raw path; a symlinked project must match the same way.
  const resolved = await fs.promises.realpath(projectPath).catch(() => projectPath);
  const slugs = new Set<string>();
  for (const p of [projectPath, resolved]) {
    slugs.add(ccProjectSlug(p));
    slugs.add(nativeStoreSlug(p));
    // The native slug keeps the drive letter's case, and our saved paths lower it.
    slugs.add(nativeStoreSlug(p.replace(/^[a-z]:/, (drive) => drive.toUpperCase())));
  }
  return slugs;
}

export async function listProjectConversations(projectPath: string, visit = false): Promise<PastSession[]> {
  const slugs = await projectChatSlugs(projectPath);
  return (await pastChatsByProject(visit)).filter((c) => slugs.has(c.slug)).map((c) => c.row);
}
