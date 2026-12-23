// The ONE check every file read a PHONE can reach goes through. The list is isPhoneDeniedPath
// (harness/tools/credential-paths.ts). Decided on the REAL path (symlinks resolved, so an innocent-looking
// link to a secret is caught) and on the name the phone typed. The computer's own windows never call this.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { canonicalize } from '../shared/artifacts/canonicalize';
import { isPhoneDeniedPath } from './harness/tools/credential-paths';

/** The code every phone read answers when it is refused here. The screens word it "kept on the computer". */
export const KEPT_ON_COMPUTER = 'kept-on-computer';

/**
 * On Windows `id_rsa.`, `id_rsa ` and `id_rsa::$DATA` all open `id_rsa`, so a typed name that does not exist
 * on disk could dodge the name check. Strip trailing dots, spaces and any `:stream` suffix from every
 * segment before matching; elsewhere this only makes the check stricter. Input is a canonicalize()'d path.
 */
export function normalizeTypedPath(canonical: string): string {
  return canonical.split('/').map((seg, i) => {
    const drive = i === 0 && /^[a-z]:$/i.test(seg);
    const noStream = drive ? seg : seg.replace(/:.*$/, '');
    return drive ? seg : noStream.replace(/[. ]+$/, '');
  }).join('/');
}

/** The home folder in both spellings (as set, and with symlinks resolved), canonical. The account's own home counts too:
 *  a copy started with a stand-in HOME can still reach it. */
async function homes(): Promise<string[]> {
  const set = [os.homedir()];
  try { set.push(os.userInfo().homedir); } catch { /* benign: no account record (some containers), so HOME is all there is */ }
  const real = await Promise.all(set.map((h) => fs.promises.realpath(h).catch(() => h))); // benign: the folder's plain name is still checked
  return [...new Set([...set, ...real].filter(Boolean).map((h) => canonicalize(h, null)))];
}

/**
 * Must a phone be refused the file at any of these paths? Each is checked as typed (made absolute) AND with
 * symlinks resolved. A path that does not exist is checked by name only: there is nothing to read.
 */
export async function isPhoneDeniedFile(...candidates: Array<string | undefined | null>): Promise<boolean> {
  const hs = await homes();
  for (const raw of candidates) {
    if (typeof raw !== 'string' || raw.length === 0) continue;
    const typed = canonicalize(path.resolve(raw), null);
    const forms = [typed, normalizeTypedPath(typed)];
    const real = await fs.promises.realpath(raw).catch(() => null);
    if (real) forms.push(canonicalize(real, null), normalizeTypedPath(canonicalize(real, null)));
    for (const form of forms) for (const h of hs) if (isPhoneDeniedPath(form, h)) return true;
  }
  return false;
}
