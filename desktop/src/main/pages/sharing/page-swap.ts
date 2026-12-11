// Crash-safe replacement of a page's package files (pages sharing task 12, design 3.9).
//
// WHY: an update or a "Replace with the new one" changes several files (page.html, page.json, programs). If the app
// stops half way, the page must not be left as a mixture that fails to open or runs a new program under an old
// approval. The order, each step checked by a test that injects a failure right after it:
//   1. the record gets a `pending` marker (after the caller has saved a pinned restore point);
//   2. every new file is written to a dot-named temp folder next to the page and read back (hash-checked);
//   3. files move into place, page.html LAST (its change reloads an open page, and by then everything else is new);
//   4. files of the old package the new one dropped are deleted (inside the old set only; never data.json);
//   5. the new record is written, which clears the marker. The record is always last.
// `recoverSwap` runs at start and when pages are listed: a leftover marker means a swap was cut short. If the files
// on disk already are the new package, it finishes step 5; otherwise it puts the restore point back.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { contentId, isDotPath, pathProblem } from '../../content-id';
import { canonicalPageJson } from './package-format';
import { readRecord, writeRecord, type ShareRecord } from './share-record';
import { assertNoLinkedParent } from './safe-write';

type SwapStep = 'pending' | 'staged' | `moved:${string}` | 'dropped' | 'record';
export interface SwapInput {
  pageDir: string;
  /** The new package's files (page.json already canonical). */
  files: Array<{ path: string; bytes: Uint8Array }>;
  /** The record to leave behind: new content id, display version, source. Written last. */
  record: ShareRecord;
  /** Which pinned restore point rollback uses (it must already exist). */
  checkpointAt: string;
  /** A seam for the tests only: a function that runs after each step and may throw to simulate a crash. */
  hooks?: { after?: (step: SwapStep) => void | Promise<void>; corruptStaged?: string };
}

const sha = (b: Uint8Array) => crypto.createHash('sha256').update(b).digest('hex');
const NOT_PROGRAMS = ['page.html', 'page.json', 'page.md', 'data.json'];

/** The package set recorded in a page.json, as safe relative paths. */
function declaredPrograms(pageJson: Buffer | null): string[] {
  if (!pageJson) return [];
  try {
    const list = JSON.parse(pageJson.toString('utf8'))?.programFiles;
    return Array.isArray(list) ? list.filter((p): p is string => typeof p === 'string' && !pathProblem(p) && !isDotPath(p) && !NOT_PROGRAMS.includes(p)) : [];
  } catch { return []; } // benign: a page.json that does not parse declares no programs
}
const readOrNull = async (f: string) => { try { return await fs.readFile(f); } catch { return null; } }; // benign: absent is a normal answer

/** The package set the files on disk make up now: page.html, page.json (canonical), page.md, declared programs. */
export async function currentSet(pageDir: string): Promise<Array<{ path: string; bytes: Uint8Array }>> {
  const out: Array<{ path: string; bytes: Uint8Array }> = [];
  const html = await readOrNull(path.join(pageDir, 'page.html')); const json = await readOrNull(path.join(pageDir, 'page.json'));
  if (html) out.push({ path: 'page.html', bytes: html });
  if (json) {
    let canon: Uint8Array = json;
    try { canon = Buffer.from(canonicalPageJson(JSON.parse(json.toString('utf8'))), 'utf8'); } catch { /* benign: a page.json that does not parse stays as it is and will not match any package */ }
    out.push({ path: 'page.json', bytes: canon });
  }
  const md = await readOrNull(path.join(pageDir, 'page.md')); if (md) out.push({ path: 'page.md', bytes: md });
  for (const p of declaredPrograms(json)) { const b = await readOrNull(path.join(pageDir, p)); if (b) out.push({ path: p, bytes: b }); }
  return out;
}

/** The content id of the page's files as they are on disk (what the record's contentId is compared to). */
export async function diskContentId(pageDir: string): Promise<string> { return contentId(await currentSet(pageDir)); }

export async function swapPackage(input: SwapInput): Promise<void> {
  const { pageDir, files, hooks } = input;
  const after = async (s: SwapStep) => { await hooks?.after?.(s); };
  const old = await readRecord(pageDir);
  if (!old) throw new Error('this page has no share record to update');
  // WHY the old set is read before anything changes: step 4 deletes only what the OLD package owned.
  const oldSet = (await currentSet(pageDir)).map((f) => f.path);
  for (const f of files) if (pathProblem(f.path) || isDotPath(f.path) || f.path === 'data.json') throw new Error(`unsafe path in package: ${f.path}`);

  // 1. marker
  await writeRecord(pageDir, { ...old, pending: { contentId: input.record.contentId, checkpointAt: input.checkpointAt, displayVersion: input.record.displayVersion, files: files.map((f) => f.path) } });
  await after('pending');

  // 2. stage and verify
  const tmp = path.join(pageDir, `.swap-${crypto.randomBytes(6).toString('hex')}`);
  try {
    for (const f of files) {
      const target = path.join(tmp, f.path);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, f.bytes, { flag: 'wx' });
      if (hooks?.corruptStaged === f.path) await fs.writeFile(target, 'corrupted');
    }
    for (const f of files) {
      const back = await fs.readFile(path.join(tmp, f.path));
      if (sha(back) !== sha(f.bytes)) throw new Error(`staged file did not verify: ${f.path}`);
    }
    await after('staged');

    // 3. move into place; page.html last
    const ordered = [...files.filter((f) => f.path !== 'page.html'), ...files.filter((f) => f.path === 'page.html')];
    let n = 0;
    for (const f of ordered) {
      const dest = path.join(pageDir, f.path);
      await assertNoLinkedParent(pageDir, f.path); // WHY: a linked folder inside the page would take the write somewhere else
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await fs.rename(path.join(tmp, f.path), dest);
      await after(`moved:${f.path === 'page.html' ? 'page.html' : ++n}`);
    }

    // 4. drop what the new package no longer has (inside the old set only)
    const kept = new Set(files.map((f) => f.path));
    for (const p of oldSet) if (!kept.has(p) && p !== 'data.json') { await assertNoLinkedParent(pageDir, p); await fs.rm(path.join(pageDir, p), { force: true }); }
    await after('dropped');
  } finally {
    // A failure part way leaves the marker for recovery; the temp folder is always ours to remove.
    await fs.rm(tmp, { recursive: true, force: true }).catch(() => {}); // benign: recovery also removes stray temp folders
  }

  // 5. record, last (no `pending`)
  const { pending: _clear, dismissed: _d, ...fresh } = input.record;
  await writeRecord(pageDir, fresh as ShareRecord);
  await after('record');
}

/** What start-up found: nothing to do, a finished swap completed, or a cut-short one rolled back. */
export type RecoverResult = 'none' | 'finished' | 'restored' | 'failed';

export async function recoverSwap(pageDir: string, restore: (checkpointAt: number) => Promise<{ ok: boolean }>): Promise<RecoverResult> {
  // Temp folders from a swap that never finished are never wanted.
  try { for (const n of await fs.readdir(pageDir)) if (n.startsWith('.swap-')) await fs.rm(path.join(pageDir, n), { recursive: true, force: true }); } catch { return 'none'; } // benign: an unreadable folder is not a page we can recover
  const rec = await readRecord(pageDir);
  if (!rec?.pending) return 'none';
  const { pending, ...rest } = rec;
  const here = await diskContentId(pageDir).catch(() => '');
  if (here === pending.contentId) {
    // Every new file landed; only the record was missing.
    await writeRecord(pageDir, { ...rest, contentId: pending.contentId, ...(pending.displayVersion !== undefined ? { displayVersion: pending.displayVersion } : {}), dismissed: undefined } as ShareRecord);
    return 'finished';
  }
  const r = await restore(Number(pending.checkpointAt));
  if (!r.ok) return 'failed'; // the marker stays so the next look tries again
  // The restore point removes what it did not have from the OLD set; files only the new version has are removed here.
  for (const p of pending.files ?? []) {
    if (pathProblem(p) || isDotPath(p) || p === 'data.json') continue;
    // Only remove a file the old record's set never had: it is not in the restored page.json's declared programs.
    const restoredPrograms = declaredPrograms(await readOrNull(path.join(pageDir, 'page.json')));
    if (!NOT_PROGRAMS.includes(p) && !restoredPrograms.includes(p)) await fs.rm(path.join(pageDir, p), { force: true });
  }
  await writeRecord(pageDir, rest as ShareRecord);
  return 'restored';
}
