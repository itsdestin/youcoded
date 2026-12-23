// Whether a path's comments live inside the file. Its own module so doc-comments-store.ts can share it
// with doc-comments-dispatch.ts without a circular import.
import path from 'path';

export type NativeFormat = 'docx' | 'xlsx';

/** Windows ignores trailing dots and spaces, so `report.docx.` opens the Word file and must count as
 *  one. On POSIX they are different files, so only Windows strips them. */
function stripWindowsTrailingDotsAndSpaces(filePath: string): string {
  return process.platform === 'win32' ? filePath.replace(/[. ]+$/, '') : filePath;
}

/** The one decision of which files hold their own comments: permission subject, write dispatch and
 *  watcher must agree. */
export function nativeFormatFor(filePath: string): NativeFormat | null {
  const ext = path.extname(stripWindowsTrailingDotsAndSpaces(filePath)).toLowerCase();
  if (ext === '.docx') return 'docx';
  if (ext === '.xlsx') return 'xlsx';
  return null;
}
