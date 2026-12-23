// The one read outside every project that a picture card needs, where the page cannot open a file:// address (the
// Android app, a dev copy): a picture the person attached. It reaches the app's own paste and upload folders and the
// phone app's folder of picked files, and nothing else.
import fs from 'fs';
import path from 'path';
import { pasteDir, uploadDir } from '../upload-store';
import { previewKind } from '../../shared/artifacts/categorization';

/** Each folder, and how many folders down its files sit: the phone app keeps one per pick (ContentCopy.kt). */
function attachmentFolders(): Array<{ dir: string; depth: number }> {
  const picked = process.env.YOUCODED_ATTACHMENTS_DIR; // set only by the Android app (BackendService.kt)
  return [{ dir: pasteDir(), depth: 0 }, { dir: uploadDir(), depth: 0 }, ...(picked ? [{ dir: picked, depth: 1 }] : [])];
}

/** Missing and outside answer alike, so this never says whether a file elsewhere exists. */
export async function authorizeAttachmentRead(absolutePath: unknown): Promise<{ ok: true; realPath: string } | { ok: false; error: string }> {
  const refused = { ok: false as const, error: 'not-allowed' };
  if (typeof absolutePath !== 'string' || !path.isAbsolute(absolutePath)) return refused;
  // Resolved first, so a link or "../" inside these folders cannot lead out of them.
  const real = await fs.promises.realpath(absolutePath).catch(() => null); // benign: a missing file is refused below
  if (!real || previewKind(real) !== 'image') return refused;
  for (const { dir, depth } of attachmentFolders()) {
    const root = await fs.promises.realpath(dir).catch(() => null); // benign: a folder not made yet holds nothing
    let parent = path.dirname(real);
    for (let i = 0; i < depth; i++) parent = path.dirname(parent);
    if (root && parent === root) return { ok: true, realPath: real };
  }
  return refused;
}
