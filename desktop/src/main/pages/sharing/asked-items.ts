// The things the scanner "asks" about (email addresses, phone numbers, home paths ...), made ready for a screen and for replacing
// (pages sharing review 3, finding 5). The choice of what a person is shown or offered is theirs and is NOT made here: this file is the
// safe plumbing every option needs. Nothing calls `replaceAskedItemInStaging` yet.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { AskedMatch } from './content-scan';
import { ASKED_EXCERPT_MAX } from './content-scan';
import type { AskedItemView } from '../../../shared/page-share-types';

/** WHY capped: a page full of numbers must not make an answer that is megabytes long over a phone's connection. */
export const MAX_ASKED_ITEMS = 200;
const MAX_NAME = 64;
const MAX_FILE = 200;

/** The version of the asked list that is allowed to leave main: bounded count, bounded text, only the fields a screen needs. */
export function askedItemViews(matches: AskedMatch[]): AskedItemView[] {
  return matches.slice(0, MAX_ASKED_ITEMS).map((m) => ({
    kind: String(m.kind).slice(0, MAX_NAME),
    file: String(m.file).slice(0, MAX_FILE),
    line: Number.isInteger(m.line) && m.line > 0 ? m.line : 1,
    excerpt: String(m.excerpt ?? '').slice(0, ASKED_EXCERPT_MAX),
  }));
}

// WHY only these three: they are the files whose bytes are not pinned by a recorded hash. A program file is hashed at prepare and a
// changed one is refused afterwards, so a replacement there would break the share instead of cleaning it.
const REPLACEABLE = ['page.html', 'page.json', 'page.md'];
// WHY this shape: the stand-in goes into JSON text as well as HTML; a quote, backslash, angle bracket or control character could break
// the file or add markup.
const STAND_IN = /^[A-Za-z0-9 ._@-]{0,64}$/;

export type ReplaceResult =
  | { ok: true; /** how many places changed, by file */ replaced: Record<string, number>; /** places the same value sits in a file this cannot change (a program file, the entries) */ notReplaced: string[] }
  | { ok: false; code: 'BAD_STAND_IN' | 'BAD_PREP_ID' | 'NOT_REPLACEABLE' | 'NOT_FOUND' };

/**
 * Replace ONE asked item with a stand-in, in the STAGED COPY ONLY (`<stagingRoot>/<prepId>`), never the person's own page.
 * The item is found by its kind, file and line; EVERY other place the same value appears in the staged page files is replaced too,
 * because leaving a second copy of an email address behind would make the first replacement a lie. Places this cannot change
 * (program files, the entries) are reported in `notReplaced`.
 */
export async function replaceAskedItemInStaging(opts: {
  stagingRoot: string; prepId: string; item: { kind: string; file: string; line: number }; standIn: string; matches: AskedMatch[];
}): Promise<ReplaceResult> {
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(opts.prepId)) return { ok: false, code: 'BAD_PREP_ID' };
  if (!STAND_IN.test(opts.standIn)) return { ok: false, code: 'BAD_STAND_IN' };
  if (!REPLACEABLE.includes(opts.item.file)) return { ok: false, code: 'NOT_REPLACEABLE' };
  const hit = opts.matches.find((m) => m.kind === opts.item.kind && m.file === opts.item.file && m.line === opts.item.line);
  if (!hit || !hit.value) return { ok: false, code: 'NOT_FOUND' };
  const stagingDir = path.join(opts.stagingRoot, opts.prepId);
  const replaced: Record<string, number> = {};
  for (const file of REPLACEABLE) {
    let text: string;
    try { text = await fs.readFile(path.join(stagingDir, file), 'utf8'); } catch { continue; } // benign: a page has no notes file
    const parts = text.split(hit.value);
    if (parts.length === 1) continue;
    replaced[file] = parts.length - 1;
    await fs.writeFile(path.join(stagingDir, file), parts.join(opts.standIn));
  }
  const notReplaced = [...new Set(opts.matches.filter((m) => m.value === hit.value && !REPLACEABLE.includes(m.file)).map((m) => m.file))];
  return { ok: true, replaced, notReplaced };
}
