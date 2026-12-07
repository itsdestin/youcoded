// Where a file named in a message from ANOTHER device may point (Destin, watching deck W-13, 2026-12-07: full parity).
//
// WHY this exists: a watching device uploads a picture or file to the running device first (the upload folder), then names it in the message by the path it got back. A path in a
// message is handed to the assistant, which reads it. So a modified paired device could name /home/<person>/.ssh/id_rsa, either as an attachment OR as an "@/path" mention in the words
// (the app turns an @-mention of an existing file into a "read this file" instruction). ONE rule covers both: after symbolic links are resolved on THIS (running) device the file must be a
// regular file inside the upload folder or the chat's project folder, and must not be on the app's never-hand-over list. Anything else makes the whole message refused, loudly, nothing delivered.
//
// The checked (resolved) paths are what is forwarded, never the peer's own strings, so a link swapped after the check cannot change where the message points.
// Accepted gap: a hard link to a secret made INSIDE the project needs write access to this device already, so it is not defended.
import fs from 'fs';
import path from 'path';

/** Is `child` the same as, or inside, `root` (both already resolved)? A sibling that shares a prefix (`/a/b-evil` vs `/a/b`) is NOT inside, and a name that merely STARTS with two dots (`..notes.txt`) is. */
function inside(root: string, child: string): boolean {
  const rel = path.relative(root, child);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}

export type Denied = (resolved: string) => Promise<boolean>;

/** The resolved path of a regular file that is allowed, or null. Missing files, directories, relative paths and anything outside the roots are null. */
async function resolveAllowedFile(candidate: string, roots: readonly string[], denied?: Denied): Promise<string | null> {
  if (typeof candidate !== 'string' || candidate.includes('\0') || !path.isAbsolute(candidate)) return null;
  let real: string;
  try {
    real = await fs.promises.realpath(candidate);
    if (!(await fs.promises.stat(real)).isFile()) return null;
  } catch { return null; } // (a path that does not exist cannot be an attachment: refused, never guessed)
  let ok = false;
  for (const r of roots) {
    if (!r) continue;
    let rr: string;
    try { rr = await fs.promises.realpath(r); } catch { continue; } // (a root that is not there allows nothing)
    if (inside(rr, real)) { ok = true; break; }
  }
  if (!ok) return null;
  if (denied && (await denied(real))) return null;
  return real;
}
export const attachmentAllowed = async (candidate: string, roots: readonly string[], denied?: Denied): Promise<boolean> => (await resolveAllowedFile(candidate, roots, denied)) !== null;

const refuse = (what: 'attachment-refused' | 'mention-refused'): never => { throw Object.assign(new Error(what), { refusal: what }); };

/** Every attachment must be allowed; answers the RESOLVED paths (forward these). Throws an error carrying `refusal` otherwise. */
export async function requireAttachmentsAllowed(list: readonly string[], roots: readonly string[], denied?: Denied): Promise<string[]> {
  const out: string[] = [];
  for (const a of list) { const r = await resolveAllowedFile(a, roots, denied); if (r === null) return refuse('attachment-refused'); out.push(r); }
  return out;
}

/** The same grammar the app's queue uses to find "@file" mentions (claude-queue-input.ts). */
const MENTION = /(^|[\s(])@(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s<>()\[\]{}"'`,;!?]+))/gu;

/**
 * An "@path" in a peer's words that names an EXISTING file must follow the attachment rule; a mention that names nothing that exists stays plain text (as it does locally).
 * `cwd` is the folder the app resolves a relative mention against (the chat's project). Throws `mention-refused` for a mention of a file outside the roots or on the deny list.
 */
export async function requireMentionsAllowed(texts: readonly string[], cwd: string | undefined, roots: readonly string[], denied?: Denied): Promise<void> {
  let seen = 0;
  for (const text of texts) {
    for (const m of text.matchAll(MENTION)) {
      if (++seen > 64) return refuse('mention-refused'); // the app itself refuses more than 64 candidates
      const candidate = m[2] ?? m[3] ?? m[4];
      if (!candidate || candidate.length > 4096) continue;
      const variants = [candidate];
      if (m[4] && /[.:]$/.test(candidate)) variants.push(candidate.slice(0, -1));
      for (const v of variants) {
        const file = path.resolve(cwd ?? '/', v);
        let exists = false;
        try { exists = (await fs.promises.stat(file)).isFile(); } catch { exists = false; } // (not there: plain text, exactly as the app treats it)
        if (exists && (await resolveAllowedFile(file, roots, denied)) === null) return refuse('mention-refused');
      }
    }
  }
}
