// "No folder": a session in an empty folder the app owns, so the assistant starts with no instructions or files.
// The renderer sends this SENTINEL as cwd and main swaps in the real path. Not an empty cwd: that means "the home
// folder", which can carry a CLAUDE.md. No Node imports here.

export const NO_FOLDER_CWD = 'youcoded://no-folder';

/** The folder's on-disk name under userData. Its basename is what every
 *  session header, strip pill and project card shows, so it reads as words. */
export const NO_FOLDER_DIR_NAME = 'No folder';

export function isNoFolderCwd(cwd: unknown): cwd is typeof NO_FOLDER_CWD {
  return cwd === NO_FOLDER_CWD;
}
