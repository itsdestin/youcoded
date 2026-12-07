// Where an attachment path that arrives from ANOTHER device may point (Destin, watching deck W-13, 2026-12-07: full parity).
//
// WHY this exists: a watching device uploads a picture or file to the running device first (the upload folder), then names it in the message by the path it got back. A path in a
// message is handed to the assistant, which reads it. So a modified paired device could name /home/<person>/.ssh/id_rsa. The rule: every path must, AFTER symbolic links are
// resolved on THIS (running) device, sit inside the upload folder or the chat's own project folder. Anything else (a ".." walk, a link pointing out, a missing file, a relative
// path, a path with a NUL) makes the whole message refused, loudly, and nothing is delivered.
import fs from 'fs';
import path from 'path';

/** Is `child` the same as, or inside, `root` (both already resolved)? A sibling that merely shares a prefix (`/a/b-evil` vs `/a/b`) is NOT inside. */
function inside(root: string, child: string): boolean {
  const rel = path.relative(root, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** Resolve one path (symlinks followed) and say whether it lies inside one of `roots`. The roots are resolved too, so a link-ed upload folder (a temp folder that is a link on macOS) works. */
export async function attachmentAllowed(candidate: string, roots: readonly string[]): Promise<boolean> {
  if (typeof candidate !== 'string' || candidate.includes('\0') || !path.isAbsolute(candidate)) return false;
  let real: string;
  try { real = await fs.promises.realpath(candidate); } catch { return false; } // (a path that does not exist cannot be an attachment: refused, never guessed)
  for (const r of roots) {
    if (!r) continue;
    let rr: string;
    try { rr = await fs.promises.realpath(r); } catch { continue; } // (a root that is not there allows nothing)
    if (inside(rr, real)) return true;
  }
  return false;
}

/** Throws an error carrying `refusal` (the router turns it into the named refusal the watcher sees) unless EVERY path is allowed. */
/** `denied` is the app's own list of files that are never handed to another device (.ssh, .env, credential stores): checked on the resolved path, even inside an allowed project folder. */
export async function requireAttachmentsAllowed(list: readonly string[], roots: readonly string[], denied?: (resolved: string) => Promise<boolean>): Promise<void> {
  for (const a of list) if (!(await attachmentAllowed(a, roots)) || (denied && (await denied(await fs.promises.realpath(a))))) throw Object.assign(new Error('attachment-refused'), { refusal: 'attachment-refused' });
}
