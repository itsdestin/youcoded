// Apply an update to a page you added: Update, Replace with the new one, Keep mine (pages sharing task 13,
// design 3.8 "Actions"). "Update and keep my changes" is the chat's job (page-update-chat.ts, task 14) and reuses
// the pieces here.
//
// The order, and why:
//  1. read the record and the person's copy: refuse while files and record disagree ("Syncing..."), because a
//     swap on top of a half-synced page would roll back the wrong thing;
//  2. fetch and validate the new package with the same code every carrier uses; it must be the SAME page
//     (package id) and actually different (content id);
//  3. an untouched copy may Update; a changed one must be Replaced on purpose (the person's version stays one
//     "Put back" away);
//  4. save a pinned restore point, then swap (page-swap.ts: record last). A full store stops it here, before any
//     file changes.
// Nothing about approvals is touched: a program or connection the update changes or adds no longer matches what
// was allowed (the fingerprint and the program-set hash differ), so the page asks again by itself.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { baseDirFor } from './page-install';
import { parsePackage, PackageError, type ValidatedPackage } from './package-format';
import { swapPackage, recoverSwap, type SwapInput } from './page-swap';
import { dismissVersion, isCopyChanged } from './page-updates';
import { readRecord, notesFingerprint, type ShareRecord } from './share-record';
import type { PageVersions } from '../page-versions';

export type UpdateChoice = 'update' | 'replace' | 'keep-mine';
export type ApplyErrorCode =
  | 'NO_RECORD' | 'NO_SOURCE' | 'SYNCING' | 'CHANGED' | 'FETCH_FAILED' | 'LINK_GONE' | 'NOT_A_PAGE' | 'NEEDS_NEWER_APP'
  | 'NOT_SAME_PAGE' | 'NOTHING_NEW' | 'BYTE_CAP' | 'CHECKPOINT_FAILED' | 'SWAP_FAILED' | 'BAD_CHOICE';
export type ApplyResult = { ok: true; contentId: string; displayVersion?: number } | { ok: false; code: ApplyErrorCode; message: string };

export interface ApplyDeps {
  /** The source's current package bytes (catalog listing or gist). Throws; a `code` of LINK_GONE is kept. */
  fetchPackage: (source: NonNullable<ShareRecord['source']>) => Promise<{ bytes: Buffer }>;
  versions: Pick<PageVersions, 'checkpoint' | 'acceptPinned' | 'restorePinned'>;
  userDataDir: () => string;
  appVersion: string;
  /** Test seam: passed to the swap so a failure can be injected after any step. */
  swapHooks?: SwapInput['hooks'];
}

const fail = (code: ApplyErrorCode, message: string): ApplyResult => ({ ok: false, code, message });

export async function readBase(deps: Pick<ApplyDeps, 'userDataDir'>, pageId: string): Promise<Buffer | undefined> {
  try { return await fs.readFile(path.join(baseDirFor(deps.userDataDir(), pageId), 'package.page')); } catch { return undefined; } // benign: a missing base only makes "changed" more cautious
}

/** The state of the person's copy: untouched, changed by them, or not yet in step with its record. */
export async function copyStatus(opts: { pageDir: string; record: ShareRecord; basePackage?: Uint8Array }): Promise<'unchanged' | 'changed' | 'syncing'> {
  // A marker means a swap began (here, or on another computer whose files are still arriving).
  if (opts.record.pending) return 'syncing';
  if (!(await isCopyChanged(opts))) return 'unchanged';
  if (opts.basePackage) {
    // The files still are what this computer was given, but the record has moved on: another computer already
    // updated and the new files have not reached this one yet. That is waiting, not a change of the person's.
    let baseId: string | null = null;
    try { baseId = parsePackage(opts.basePackage).contentId; } catch { baseId = null; } // benign: an unreadable base cannot prove syncing
    if (baseId && baseId !== opts.record.contentId && !(await isCopyChanged({ ...opts, record: { ...opts.record, contentId: baseId } }))) return 'syncing';
  }
  return 'changed';
}

/** Fetch, check and describe the new version, or the reason it cannot be used. */
export async function fetchNewVersion(deps: ApplyDeps, record: ShareRecord): Promise<{ ok: true; validated: ValidatedPackage; bytes: Buffer } | { ok: false; error: ApplyResult }> {
  if (!record.source || record.source.kind === 'file') return { ok: false, error: fail('NO_SOURCE', 'This page has no place to look for updates.') };
  let bytes: Buffer;
  try { bytes = (await deps.fetchPackage(record.source)).bytes; }
  catch (e) {
    if ((e as { code?: string })?.code === 'LINK_GONE') return { ok: false, error: fail('LINK_GONE', 'This page is no longer shared.') };
    return { ok: false, error: fail('FETCH_FAILED', 'The new version could not be fetched. Try again.') };
  }
  let validated: ValidatedPackage;
  try { validated = parsePackage(bytes, { appVersion: deps.appVersion }); }
  catch (e) {
    if (e instanceof PackageError && e.code === 'NEEDS_NEWER_APP') return { ok: false, error: fail('NEEDS_NEWER_APP', 'This version needs a newer YouCoded.') };
    return { ok: false, error: fail('NOT_A_PAGE', 'The new version is not a page YouCoded can open.') };
  }
  if (validated.pkg.id !== record.packageId) return { ok: false, error: fail('NOT_SAME_PAGE', 'The new version is a different page.') };
  if (validated.contentId === record.contentId) return { ok: false, error: fail('NOTHING_NEW', 'You already have the newest version.') };
  return { ok: true, validated, bytes };
}

/** Swap a validated package into a page, with a restore point first. The caller decides who may do it. */
export async function installVersion(deps: ApplyDeps, input: { pageId: string; pageDir: string; record: ShareRecord; validated: ValidatedPackage; bytes: Buffer; keepRestorePoint?: boolean; /** Runs after the restore point exists and before any file changes. */ beforeSwap?: (restoreAt: number) => Promise<void> }): Promise<ApplyResult & { restoreAt?: number }> {
  const { validated, record } = input;
  const cp = await deps.versions.checkpoint(input.pageId, 'Before an update', { full: true, pinned: true });
  if (!cp.ok) return fail(cp.reason === 'BYTE_CAP' ? 'BYTE_CAP' : 'CHECKPOINT_FAILED', cp.message);
  // WHY before the swap (code review, finding 6): keep-my-changes records what Keep / Put back need here, so a cut-off
  // between the swap and that record can never leave an updated page with no way back.
  if (input.beforeSwap) {
    try { await input.beforeSwap(cp.at); }
    catch (e) { await deps.versions.acceptPinned(input.pageId, cp.at); throw e; } // the page is untouched, so the point is not needed
  }
  // WHY an ordinary version too (code review, finding 2): the pinned point above is only reachable by Put back inside
  // keep-my-changes and by crash recovery. The Versions list in the page's chat reads the ordinary list, so the
  // person's old page.html, page.json and page.md are also saved there; that is how they get back to their work after
  // Update or Replace. (Programs are not in that list; the pinned point still holds them.)
  await deps.versions.checkpoint(input.pageId, 'Before an update');
  const newNotes = validated.files.find((f) => f.path === 'page.md');
  // WHY the record is rebuilt here: source, origin and install time carry over; only what was received changes.
  // WHY notes are decided by fingerprint (code review, finding 1c): an earlier Allow or Don't-use covers the exact notes
  // the person saw. Notes that differ (the stranger controls this file) go back to waiting, so an update can never
  // ride on an old Allow.
  const { notes: _n, notesHash: _h, ...rest } = record;
  const sameAnswer = !!newNotes && !!record.notes && record.notes !== 'withheld' && record.notesHash === notesFingerprint(newNotes.bytes);
  const next: ShareRecord = {
    ...rest, contentId: validated.contentId, displayVersion: validated.pkg.version,
    // The old fingerprint is kept with 'withheld' so the question can say the notes CHANGED; 'withheld' never passes.
    ...(sameAnswer ? { notes: record.notes, notesHash: record.notesHash } : newNotes ? { notes: 'withheld' as const, ...(record.notesHash ? { notesHash: record.notesHash } : {}) } : {}),
  };
  try { await swapPackage({ pageDir: input.pageDir, files: validated.files, record: next, checkpointAt: String(cp.at), hooks: deps.swapHooks }); }
  catch {
    // WHY at once (code review, finding 3): recovery otherwise runs once per page folder per app run, so "put right when it is
    // opened again" was false until a restart and the marker made every later Update say "Syncing". Roll back now.
    const back = await recoverSwap(input.pageDir, (at) => deps.versions.restorePinned(input.pageId, at)).catch(() => 'failed' as const);
    if (back === 'restored') {
      await deps.versions.acceptPinned(input.pageId, cp.at); // rolled back: the point is no longer waiting on anyone
      return { ...fail('SWAP_FAILED', 'The update could not be finished. Your page was put back the way it was.'), restoreAt: cp.at };
    }
    if (back !== 'finished') return fail('SWAP_FAILED', 'The update could not be finished, and your page could not be put back yet. It will be tried again the next time the app starts.');
    // 'finished': every new file had landed and only the record was missing; recovery wrote it, so the update did succeed.
  }
  // The new package is the new base for later updates (best effort, per computer).
  const base = baseDirFor(deps.userDataDir(), input.pageId);
  await fs.mkdir(base, { recursive: true }).then(() => fs.writeFile(path.join(base, 'package.page'), input.bytes)).catch(() => {}); // benign: a missing base only makes a later "changed?" more cautious
  if (!input.keepRestorePoint) await deps.versions.acceptPinned(input.pageId, cp.at);
  return { ok: true, contentId: validated.contentId, displayVersion: validated.pkg.version, restoreAt: cp.at };
}

export async function applyUpdate(deps: ApplyDeps, input: { pageId: string; pageDir: string; choice: UpdateChoice; contentId?: string }): Promise<ApplyResult> {
  const record = await readRecord(input.pageDir);
  if (!record) return fail('NO_RECORD', 'This page has no update information.');

  if (input.choice === 'keep-mine') {
    let id = input.contentId;
    // WHY the shape is checked here (code review, finding 9b): a phone can send any string, which was written into the synced
    // record; one starting with "/" made the write throw. Only a real content id is accepted.
    if (id !== undefined && !/^sha256:[0-9a-f]{64}$/.test(id)) return fail('BAD_CHOICE', 'That is not a choice.');
    if (!id) {
      const got = await fetchNewVersion(deps, record);
      if (!got.ok) return got.error;
      id = got.validated.contentId;
    }
    await dismissVersion(input.pageDir, id);
    return { ok: true, contentId: id };
  }
  if (input.choice !== 'update' && input.choice !== 'replace') return fail('BAD_CHOICE', 'That is not a choice.');

  const base = await readBase(deps, input.pageId);
  const status = await copyStatus({ pageDir: input.pageDir, record, basePackage: base });
  if (status === 'syncing') return fail('SYNCING', 'Syncing... try again in a moment.');
  // WHY: Update is the one-button path for an untouched copy. A changed one must never be overwritten by it.
  if (status === 'changed' && input.choice === 'update') return fail('CHANGED', 'You changed this page. Choose what to do with your changes.');

  const got = await fetchNewVersion(deps, record);
  if (!got.ok) return got.error;
  return installVersion(deps, { pageId: input.pageId, pageDir: input.pageDir, record, validated: got.validated, bytes: got.bytes });
}
