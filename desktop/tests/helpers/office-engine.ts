// Shared set-up for the Office engine tests (the editor's commands, the window-side channels).
// WHY one helper: both drive the same real sessions and commands with a stand-in translator, and
// both need the same fixtures and the same "wait for the translator to be mid-way" pattern.
import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const fixture = (name: string) => fileURLToPath(new URL(`../office/fixtures/${name}`, import.meta.url));

export const ADDON_ROOT = fileURLToPath(new URL('../../office-addon/', import.meta.url));
// WHY: CI's desktop job may not have downloaded the bundled converter; tests that need it skip.
export const HAS_ADDON = existsSync(path.join(ADDON_ROOT, 'manifest.json'));
export const MEMO = fixture('memo.docx');
export const NOTICE = fixture('notice.docx');
export const PICTURE = fixture('picture.docx');
export const LEDGER = fixture('ledger.xlsx');
export const PAGES = fixture('pages.docx');
// The bundled converter's first run in a test process is slow (it loads its fonts and data).
export const X2T_WARMUP_BUDGET_MS = 120_000;

export const ZIP_HEAD = Buffer.from('PK\x03\x04');
/** The editor's bytes, as the commands receive them. */
export const b64 = (text: string) => Buffer.from(text).toString('base64');

/** A stand-in translator that writes a small, valid-looking document (zip signature first). */
export const fakeDoc = async (_r: string, _f: string, to: string) => {
  await writeFile(to, Buffer.concat([ZIP_HEAD, Buffer.alloc(64)]));
};
/** A stand-in translator whose output carries its input, so a test can tell which edits landed. */
export const echoDoc = async (_r: string, from: string, to: string) => {
  await writeFile(to, Buffer.concat([ZIP_HEAD, await readFile(from)]));
};

/** A promise a test settles by hand. */
export function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

/** The message a failed promise carried (fails the test when it succeeds). */
export const failure = (p: Promise<unknown>) =>
  p.then(
    () => { throw new Error('expected a failure, but it succeeded'); },
    (e: Error) => e.message,
  );
