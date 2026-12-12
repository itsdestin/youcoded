// Shared setup for the document-comments scenario tests: a throwaway project folder, the recorded Word/Excel files,
// the selectors every scenario points at, and the "rewrite until the watch proves itself live" probe.
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { CellSelector, CommentSelector } from '../../src/shared/doc-comments-types';

export const FIXTURES_DIR = path.join(__dirname, '..', 'fixtures', 'doc-comments');

export const CELL_A1: CommentSelector = { kind: 'cell', selector: { type: 'CellSelector', cell: 'A1' } as CellSelector };
/** An Excel write must name its sheet (the recorded workbook has two). */
export const SHEET_Q3_A1: CommentSelector = { kind: 'cell', selector: { type: 'CellSelector', cell: 'A1', sheet: 'Q3' } as CellSelector };
export const sheetCell = (cell: string): CommentSelector => ({ kind: 'cell', selector: { type: 'CellSelector', cell, sheet: 'Q3' } as CellSelector });
export const textQuote = (exact: string, suffix = ''): CommentSelector => ({
  kind: 'text', selector: { type: 'TextQuoteSelector', exact, prefix: '', suffix, occurrence: 0 },
});
/** A sentence the recorded launch-brief.docx really contains. */
export const WORD_QUOTE = textQuote('Marketing emails go out');

/** A fresh project folder (real path, so file-open comparisons hold); `done()` removes it. */
export async function makeRoot(prefix: string): Promise<{ root: string; done: () => Promise<void> }> {
  const root = await fs.promises.realpath(await fs.promises.mkdtemp(path.join(os.tmpdir(), prefix)));
  return { root, done: () => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 5 }) };
}

export async function copyFixture(root: string, fixture: string, rel: string): Promise<string> {
  const target = path.join(root, rel);
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  await fs.promises.copyFile(path.join(FIXTURES_DIR, fixture), target);
  return target;
}

/** True when the path exists (the "no leftover sidecar" checks read better as a question). */
export const exists = (p: string) => fs.promises.access(p).then(() => true, () => false);

/** Run `write` over and over until `landed()` — a write into a watch's start-up gap (macOS) is lost, so one write is
 *  not proof. Spacing exceeds the 500ms write-stability window, or a rewrite restarts the pending write forever. */
export async function writeUntilSeen(write: (attempt: number) => Promise<void>, landed: () => boolean, deadlineMs = 12_500): Promise<void> {
  const deadline = Date.now() + deadlineMs;
  for (let attempt = 0; Date.now() < deadline; attempt++) {
    await write(attempt);
    const rewriteAt = Date.now() + 2500;
    while (Date.now() < rewriteAt) {
      if (landed()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
  }
  throw new Error(`no change event within ${deadlineMs}ms`);
}
