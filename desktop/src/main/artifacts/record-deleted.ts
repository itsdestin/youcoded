// Lists files a command deleted under the chat's files, so their safety copies can be reached.
import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveTrackedPath } from '../../shared/artifacts/resolve-tracked-path';
import { log } from '../logger';
import { appendVersion } from './artifact-store';
import { invalidateDiscoveryCache } from './project-file-discovery';
import { applyGitTreatmentCoalesced, ensureProjectCoalesced } from './project-manager';
import { invalidateSidecarIdCache } from './project-watcher';

/** True only when every file is now listed. Never rejects: the command has already run. */
export async function recordDeletedFiles(
  projectRoot: string, sessionId: string, files: string[], claudeDir: string = path.join(os.homedir(), '.claude'),
): Promise<boolean> {
  try {
    // The command may have removed the chat's own folder: never make it again just to hold a list.
    if (!(await fsp.stat(projectRoot)).isDirectory()) return false;
    const { project } = await ensureProjectCoalesced(claudeDir, projectRoot, sessionId);
    await applyGitTreatmentCoalesced(projectRoot);
    const results = await Promise.all(files.map((file) => appendVersion(projectRoot, project.id, project.name, {
      ...resolveTrackedPath(file, projectRoot), sessionId, type: 'delete', author: 'agent',
    })));
    invalidateSidecarIdCache(projectRoot);
    invalidateDiscoveryCache(projectRoot);
    return results.every((r) => r.committed);
  } catch (e) {
    log('WARN', 'FileVersions', 'deleted files could not be listed', { code: (e as NodeJS.ErrnoException).code ?? null, error: String((e as Error).message) });
    return false;
  }
}
