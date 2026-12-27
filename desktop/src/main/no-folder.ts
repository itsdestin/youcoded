// Where a "No folder" session runs: <userData>/No folder (sentinel: shared/no-folder.ts).
import fs from 'fs';
import path from 'path';
import { NO_FOLDER_DIR_NAME, isNoFolderCwd } from '../shared/no-folder';
import { homeIsAppPrivate } from './saved-folders';

/** This device's own No folder, made if missing. */
export function ownNoFolder(userDataDir: string): string {
  const dir = path.join(userDataDir, NO_FOLDER_DIR_NAME);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** `emptyIsNoFolder`: on the phone, home is the app's own private folder, so a NEW session with
 *  no folder gets "No folder" too. Desktop home is the user's; a resume names its own folder. */
export function resolveNoFolderCwd<T extends { cwd?: string; resumeSessionId?: string }>(
  opts: T, userDataDir: string, { emptyIsNoFolder = homeIsAppPrivate() }: { emptyIsNoFolder?: boolean } = {},
): T {
  const emptyNew = emptyIsNoFolder && !opts.cwd && !opts.resumeSessionId;
  if (!isNoFolderCwd(opts.cwd) && !emptyNew) return opts;
  return { ...opts, cwd: ownNoFolder(userDataDir) };
}
