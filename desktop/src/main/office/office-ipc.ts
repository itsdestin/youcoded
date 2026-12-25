// The office:* channels. Main re-checks everything: an invoke needs an allow-listed command and a token for a document
// the ASKING window opened. ipcMain is passed in for tests.
import { randomBytes } from 'node:crypto';
import { constants as fsc, promises as fsp } from 'node:fs';
import path from 'node:path';
import { types as utilTypes } from 'node:util';
import { OFFICE_MAX_BYTES, type OfficeFile, type OfficeOpen, type OfficeSaveCopyResult, type OfficeStatus, type OfficeVersion } from '../../shared/office-types';
import { authorizeArtifactWrite } from '../artifacts/write-authorization';
import { log } from '../logger';
import { saveEditorSettings } from './editor-settings';
import { createOfficeCommands, OFFICE_COMMANDS, type EditorBinData } from './office-commands';
import { grantPicked } from './office-pictures';
import { phoneWindows } from './office-phone-door';
import { forgetPhoneRecord, keepPhoneRecordsIn } from './office-phone-record';
import { watchOfficeFile } from './office-watch';
import { discardRecoveryFor, keepRecoveryIn, moveRecovery, offerRecovery, pruneRecovery } from './office-recovery';
import type { createSessions, OfficeSession } from './office-sessions';
import type { PrintOutcome } from './office-print';
import { formatFor } from './x2t';
import * as versions from './versions';
import { createPruneScheduler, type PruneScheduler } from './prune-schedule';
import * as recent from './recent';
import { copyBeside, nameProblem, NameTaken, renameNoClobber } from './office-file-ops';
import { answerBy, blankName, createBlank, describeFile, isOfficeKind, kindFor, startWalk, type ProjectWalk, type WalkOptions } from './office-home';

type Sessions = ReturnType<typeof createSessions>;

// Matches preload.ts; tests/bridge-surface.test.ts pins them.
const CHANNELS = [
  'office:status',
  'office:create',
  'office:pick',
  'office:open',
  'office:invoke',
  'office:close',
  'office:versions',
  'office:restore',
  'office:save-copy',
  'office:rename',
  'office:duplicate',
  'office:forget-recent',
] as const;

// Same literal as main.ts's privileged-scheme list.
const SCHEME = 'office';

const MSG = {
  unavailable: "This copy of YouCoded doesn't include Office.",
  missing: 'This file no longer exists.',
  unsupported: "Office can't open this kind of file yet.",
  tooLarge: "This file is larger than 200 MB, which Office can't open.",
  protected: "Office can't open files in this protected folder.",
  needsConfirm: "Office can't open settings files like this one yet.",
  noPermission: "Office doesn't have permission to open this file.",
  openElsewhere: 'This file is already open in another window. Close it there, then try again.',
  openOnPhone: 'This file is open on a phone or browser connected to this computer. Close it there, then try again.',
  couldNotOpen: "Office couldn't open this file.",
  couldNotCopy: "Office couldn't save a copy of this file.",
  refused: 'refused',
  createProtected: "Office can't create files in this protected folder.",
  createNeedsConfirm: "Office can't create files in this folder yet.",
  createFolderGone: 'This folder no longer exists.',
  couldNotCreate: "Office couldn't create a new file.",
  createNoPermission: "Office doesn't have permission to create files in this folder.",
  changeProtected: "Office can't change files in this protected folder.",
  changeNeedsConfirm: "Office can't change settings files like this one yet.",
  folderGone: "This file's folder no longer exists.",
  stillSaving: 'This file is still being saved. Try again in a moment.',
  couldNotRestore: "Office couldn't restore this version.",
  renameOpen: 'Close this file in Office first, then rename it.',
  nameTaken: 'A file with that name is already in this folder.',
  cantFind: "Office can't find this file.",
  renamePermission: "Office doesn't have permission to rename this file.",
  renameReadOnly: "This file is on a read-only disk, so Office couldn't rename it.",
  couldNotRename: "Office couldn't rename this file.",
  copyPermission: "Office doesn't have permission to make a copy of this file.",
  copyReadOnly: "This file is on a read-only disk, so Office couldn't make a copy of it.",
  copyDiskFull: "The disk is full, so Office couldn't make a copy of this file.",
  couldNotCopyFile: "Office couldn't make a copy of this file.",
  tooManyCopies: 'This file already has a lot of copies in this folder. Rename or remove some first.',
  printing: 'Office is already printing a document. Finish or cancel that first.',
  noPrinter: "Office couldn't find a printer on this computer.",
  couldNotPrint: "Office couldn't open the print window.",
} as const;

/** A walk on a hung folder never ends: cap how many run. */
const MAX_WALKS = 2;
/** How long a slow walk's finished list waits for the page to ask again. */
const HELD_WALK_MS = 60_000;

/** Autosave is far too frequent to keep every version. */
const AUTOSAVE_SNAPSHOT_MS = 10 * 60 * 1000;
/** The tidy-up reads every index, so bursts run it once. */
const PRUNE_MIN_GAP_MS = 5 * 60 * 1000;

export interface OfficeIpcMain {
  handle(channel: string, listener: (event: any, ...args: any[]) => unknown): void;
  removeHandler(channel: string): void;
}

interface OfficeSender {
  id: number;
  once(event: 'destroyed', listener: () => void): unknown;
  on?(event: 'render-process-gone' | 'did-start-navigation' | 'back', listener: (details?: { isMainFrame?: boolean; isSameDocument?: boolean }) => void): unknown;
  isDestroyed?(): boolean;
  /** A paired phone: one editor per file, and an open or close may be repeated or lost on the way. */
  single?: boolean;
  send?(channel: string, ...args: unknown[]): void;
}

export interface OfficeIpcDeps {
  /** Fetched per request: the registry goes away at quit. Null = unavailable. */
  getSessions(): Sessions | null;
  available(): Promise<boolean>;
  root: string;
  userData: string;
  /** Tests pass a fake; main.ts omits it so this file never imports electron. */
  pickCopyTarget?(sender: unknown, filePath: string): Promise<string | null | { refused: string }>;
  /** Delayed so the tidy-up (reads every index, may delete) never competes with startup. Tests omit it. */
  pruneVersionsAfterMs?: number;
  /** Where a new file goes with no focused conversation; without it such a create fails. */
  documents?: string;
  /** null when cancelled. Optional so this file never imports electron. */
  pickFile?(sender: unknown): Promise<OfficeFile | null>;
  /** Test seams for the project walk. */
  walkFs?: WalkOptions['fs'];
  walkDeadlineMs?: number;
  pickEditorFiles?(sender: unknown, opts: { multiple: boolean; filters: unknown }): Promise<string[] | null>;
  pickSaveTarget?(sender: unknown, opts: { filters: unknown; folder: string; name: string; ext: string }): Promise<string | null | { refused: string }>;
  printPdf?(file: string): Promise<PrintOutcome>;
  /** True when the person accepts saving a PDF instead. */
  offerPdf?(sender: unknown, message: string): Promise<boolean>;
  /** Test seam: the translator. */
  convert?: Parameters<typeof createOfficeCommands>[0]['convert'];
}



const fail = (message: string): OfficeOpen => ({ ok: false, message });

/** Logs carry an error's kind and code, never its message (it can name paths). */
const errorKind = (e: unknown) => ({
  kind: e instanceof Error ? e.name : typeof e,
  code: (e as NodeJS.ErrnoException | null)?.code ?? null,
});
let activePruner: PruneScheduler | null = null;

const PICTURE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'bmp', 'svg', 'ico', 'tif', 'tiff', 'webp']);
/** The editor's picture filter offers TIFF, which cannot be drawn (office-pictures.ts), and "All files": either way
 *  the person could pick something and get nothing. TIFF stays in PICTURE_EXTS, or picturesOnly would refuse Insert
 *  Picture altogether. */
function drawableOnly(filters: unknown): unknown {
  return (filters as Array<{ extensions: string[] }>).map((f) => ({ ...f, extensions: f.extensions.filter((e) => !/^(tiff?|\*)$/i.test(e)) })).filter((f) => f.extensions.length > 0);
}
/** True for Insert → Picture, false for the editor's own Open. */
function picturesOnly(raw: unknown): boolean {
  if (!Array.isArray(raw)) return false;
  let pictures = false;
  for (const f of raw) {
    const exts = f && typeof f === 'object' && Array.isArray((f as { extensions?: unknown }).extensions) ? (f as { extensions: unknown[] }).extensions : null;
    if (!exts) return false;
    for (const e of exts) {
      if (e === '*') continue;
      if (typeof e !== 'string' || !PICTURE_EXTS.has(e.toLowerCase())) return false;
      pictures = true;
    }
  }
  return pictures;
}

// save_dialog answers an opaque handle yc-save/<random>/<name> (the frame never learns a folder); save_file_as writes
// only where main's dialog recorded for it, once.
const SAVE_HANDLE = /^yc-save\/[0-9a-f]{32}\/[^/\\]+$/;
const saveTargets = new WeakMap<OfficeSession, Map<string, string>>();

export function registerOfficeIpc(ipc: OfficeIpcMain, deps: OfficeIpcDeps): void {
  // ipcMain.handle throws on re-registration (dev reload).
  for (const ch of CHANNELS) ipc.removeHandler(ch);
  void keepPhoneRecordsIn(deps.userData).catch((e) => log('WARN', 'Office', 'tidying phones\' places failed', errorKind(e)));
  keepRecoveryIn(deps.userData); // where each open document's crash-recovery journal lives
  void pruneRecovery().catch((e) => log('WARN', 'Office', 'tidying recovery journals failed', errorKind(e)));
  activePruner?.cancel();
  const pruner = activePruner = deps.pruneVersionsAfterMs === undefined ? null
    : createPruneScheduler(() => versions.pruneAll(deps.userData), { delayMs: deps.pruneVersionsAfterMs, minGapMs: PRUNE_MIN_GAP_MS });
  pruner?.request(); // the startup pass

  // One commands instance per registry: it holds each document's save queue.
  let commands: { reg: Sessions; run: ReturnType<typeof createOfficeCommands> } | null = null;
  const commandsFor = (reg: Sessions) => {
    if (commands?.reg !== reg) commands = { reg, run: createOfficeCommands({ root: deps.root, sessions: reg, onOpened, onSaved, wantsBefore: snapshotDue, convert: deps.convert }) };
    return commands.run;
  };

  // Both run in the document's queue; a failure is only logged.
  async function onOpened(s: OfficeSession): Promise<void> {
    const bytes = await fsp.readFile(s.path);
    // An empty file has nothing to restore.
    if (bytes.length > 0 && await versions.snapshot(deps.userData, s.path, 'opened', bytes)) pruner?.request();
  }
  // Asked before reading the previous file (up to 200 MB).
  const snapshotDue = (s: OfficeSession) => Date.now() - s.lastSnapshotAt > AUTOSAVE_SNAPSHOT_MS;
  async function onSaved(s: OfficeSession, before: Buffer | null, changedOutside = false): Promise<void> {
    // before = the file just before this save. An outside change is kept regardless of pace.
    if (!before?.length || (!changedOutside && !snapshotDue(s))) return;
    try {
      if (await versions.snapshot(deps.userData, s.path, 'autosave', before)) pruner?.request();
    } finally {
      // Set even on failure, or a full disk is retried on every autosave.
      s.lastSnapshotAt = Date.now();
    }
  }

  const isReady = async (): Promise<Sessions | null> => {
    const reg = deps.getSessions();
    return reg && (await deps.available()) ? reg : null;
  };

  // A closed or crashed window never sends office:close.
  const watched = new Set<number>();
  const generations = new Map<number, number>();
  const closing = new Map<number, Promise<void>>();
  // A window can open one file in two places with one token; only the last close ends the session.
  const opens = new Map<number, Map<string, number>>();
  function tellIfChanged(sender: OfficeSender, token: string): void {
    const reg = deps.getSessions();
    const docPath = reg?.get(token)?.path;
    if (!reg || !docPath) return;
    void commandsFor(reg).changedOutside(token).then((changed) => {
      try { if (changed) sender.send?.('office:changed', { path: docPath, token, outside: true }); } catch { /* benign: the window is going */ }
    });
  }

  function watch(sender: OfficeSender): void {
    const id = sender.id;
    if (watched.has(id)) return;
    watched.add(id);
    generations.set(id, 0);
    const lostPage = () => {
      // The window survives a renderer crash; its editor and open counts do not.
      generations.set(id, (generations.get(id) ?? 0) + 1);
      opens.delete(id);
      const stopped = (deps.getSessions()?.closeAllFor(id) ?? Promise.resolve())
        .catch((e) => log('WARN', 'Office', 'closing a gone window\'s documents failed', errorKind(e)));
      closing.set(id, stopped);
      void stopped.then(() => { if (closing.get(id) === stopped) closing.delete(id); });
    };
    sender.on?.('render-process-gone', lostPage);
    sender.on?.('did-start-navigation', (details) => {
      if (details?.isMainFrame && !details.isSameDocument) lostPage();
    });
    // A phone is told nothing while it is away.
    sender.on?.('back', () => { for (const token of opens.get(id)?.keys() ?? []) tellIfChanged(sender, token); });
    sender.once('destroyed', () => {
      lostPage();
      watched.delete(id);
      generations.delete(id);
    });
  }

  // Two racing opens of one file must share one session.
  const opening = new Map<string, Promise<OfficeSession>>();

  async function open(sender: OfficeSender, filePath: unknown): Promise<OfficeOpen> {
    watch(sender);
    const generation = generations.get(sender.id);
    await closing.get(sender.id);
    const reg = await isReady();
    if (!reg) return fail(MSG.unavailable);
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) return fail(MSG.couldNotOpen);

    // Realpath, so a link and its target are one session and protections judge the real location.
    let realPath: string;
    try {
      const auth = await authorizeArtifactWrite({ projectRoot: path.dirname(filePath), fullPath: filePath, mustStayInRoot: false });
      if (!auth.ok) {
        if (auth.error === 'protected-path') return fail(MSG.protected);
        if (auth.error === 'needs-confirm') return fail(MSG.needsConfirm);
        return fail(MSG.missing);
      }
      realPath = auth.realPath;
      // Authorization accepts a missing file (saving new ones), so check existence here.
      const info = await fsp.stat(realPath);
      if (!info.isFile() || formatFor(realPath) === null) return fail(MSG.unsupported);
      if (info.size > OFFICE_MAX_BYTES) return fail(MSG.tooLarge);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return fail(MSG.missing);
      if (code === 'EACCES' || code === 'EPERM') return fail(MSG.noPermission);
      // Cause unknown: general message, detail to the log.
      log('ERROR', 'Office', 'office:open failed', { error: String(e), code: code ?? null });
      return fail(MSG.couldNotOpen);
    }

    let session = reg.byPath(realPath);
    if (!session) {
      let pending = opening.get(realPath);
      if (!pending) {
        pending = reg.open(realPath, sender.id);
        opening.set(realPath, pending);
        const clear = () => void opening.delete(realPath);
        pending.then(clear, clear);
      }
      try {
        session = await pending;
      } catch (e) {
        log('ERROR', 'Office', 'office:open could not start a session', errorKind(e));
        return fail(MSG.couldNotOpen);
      }
    }
    // The token is bound to the owning window.
    if (session.senderId !== sender.id) {
      const phone = phoneWindows.get(session.senderId);
      if (!phone) return fail(MSG.openElsewhere);
      if (!phone.endIfAway()) return fail(MSG.openOnPhone);
      // Its typing is in its recovery journal and, if it returns, in its editor (office-commands.ts continueFrom).
      return open(sender, filePath);
    }
    // The window may have closed during the open; nothing else would end this session.
    if (sender.isDestroyed?.() || generations.get(sender.id) !== generation) {
      void reg.close(session.token).catch(() => {});
      return fail(MSG.couldNotOpen);
    }
    watch(sender);
    const mine = opens.get(sender.id) ?? new Map<string, number>();
    opens.set(sender.id, mine);
    mine.set(session.token, sender.single ? 1 : (mine.get(session.token) ?? 0) + 1);
    const { token: docToken, path: docPath } = session;
    session.stopWatching ??= watchOfficeFile(docPath, () => tellIfChanged(sender, docToken));
    // Recent = successfully opened, by real path. Not awaited: it must never delay an open.
    const kind = kindFor(realPath);
    if (kind) void recent.add(deps.userData, describeFile(realPath, kind, new Date())).catch((e) => log('WARN', 'Office', 'adding to Recent failed', errorKind(e)));
    // Edits kept for a file changed outside: offered, never replayed on their own.
    const recoverOffer = await offerRecovery(realPath).catch((e) => { log('WARN', 'Office', 'checking for kept edits failed', errorKind(e)); return false; });
    // Said before anything is typed; saving refuses it anyway (office-commands.ts).
    const readOnly = await fsp.access(realPath, fsc.W_OK).then(() => false, () => true);
    return { ok: true, token: session.token, origin: `${SCHEME}://${session.token}`, ...(recoverOffer ? { recoverOffer: true } : {}), ...(readOnly ? { readOnly: true } : {}) };
  }

  async function invoke(sender: OfficeSender, token: unknown, cmd: unknown, args: unknown): Promise<unknown> {
    if (typeof token !== 'string' || typeof cmd !== 'string' || !OFFICE_COMMANDS.has(cmd)) throw new Error(MSG.refused);
    const reg = deps.getSessions();
    const s = reg?.get(token);
    if (!reg || !s || s.senderId !== sender.id) throw new Error(MSG.refused);
    // Plain objects only.
    const a = args && typeof args === 'object' && !Array.isArray(args) ? (args as Record<string, unknown>) : {};
    if (cmd === 'open_dialog') return openDialog(sender, s, a);
    if (cmd === 'save_dialog') return saveDialog(sender, s, a);
    if (cmd === 'save_file_as') return saveFileAs(reg, s, a);
    if (cmd === 'print_document') return printDocument(sender, reg, s, a);
    if (cmd === 'save_editor_settings') return saveSettings(a);
    return commandsFor(reg)(token, cmd, a);
  }

  // Null even on failure: an unsaved setting is not worth interrupting, and the error names paths.
  async function saveSettings(a: Record<string, unknown>): Promise<null> {
    try {
      await saveEditorSettings(deps.userData, a.settings);
    } catch (e) {
      log('WARN', 'Office', 'editor settings could not be saved', errorKind(e));
    }
    return null;
  }

  // Insert → Picture. Only handles granted to THIS document go back (office-pictures.ts).
  async function openDialog(sender: OfficeSender, s: OfficeSession, a: Record<string, unknown>): Promise<string | string[] | null> {
    const multiple = a.multiple === true;
    // Only picture insert: the editor's own Open would reload the file and drop unsaved edits.
    if (!picturesOnly(a.filters)) return null;
    let paths: string[] | null;
    try {
      const pick = deps.pickEditorFiles ?? (await import('./office-dialogs')).pickEditorFiles;
      paths = await pick(sender, { multiple, filters: drawableOnly(a.filters) });
    } catch (e) {
      // The frame sees a cancel; dialog errors can name folders.
      log('WARN', 'Office', 'editor file dialog failed', errorKind(e));
      return null;
    }
    if (!paths?.length) return null;
    const handles = grantPicked(s, paths);
    // Tauri's shape.
    return multiple ? handles : handles[0];
  }

  // Save As / Download / PDF: returns a handle only this document can spend.
  async function saveDialog(sender: OfficeSender, s: OfficeSession, a: Record<string, unknown>): Promise<string | null> {
    let chosen: string | null | { refused: string };
    try {
      const pick = deps.pickSaveTarget ?? (await import('./office-dialogs')).pickSaveTarget;
      // Save As starts in the document's folder.
      chosen = await pick(sender, { filters: a.filters, folder: path.dirname(s.path), name: path.basename(s.path, path.extname(s.path)), ext: path.extname(s.path).slice(1).toLowerCase() });
    } catch (e) {
      log('WARN', 'Office', 'editor save dialog failed', errorKind(e));
      return null;
    }
    if (chosen === null) return null;
    // Names only the file.
    if (typeof chosen === 'object') throw new Error(chosen.refused);
    let mine = saveTargets.get(s);
    if (!mine) saveTargets.set(s, (mine = new Map()));
    const handle = `yc-save/${randomBytes(16).toString('hex')}/${path.basename(chosen)}`;
    mine.set(handle, chosen);
    return handle;
  }

  // Writes where the dialog said; the folder name is for YouCoded's note, not the frame.
  async function saveFileAs(reg: Sessions, s: OfficeSession, a: Record<string, unknown>): Promise<{ name: string; folder: string; file?: OfficeFile }> {
    const handle = a.path;
    const target = typeof handle === 'string' && SAVE_HANDLE.test(handle) ? saveTargets.get(s)?.get(handle) : undefined;
    if (!target) throw new Error(MSG.refused);
    // One save per dialog.
    saveTargets.get(s)?.delete(handle as string);
    await commandsFor(reg).saveAs(s.token, target, { text: a.text, json: a.json });
    // A .docx/.xlsx/.pptx copy returns `file` so it opens in a new tab; other exports do not. Never forwarded to the
    // frame.
    const kind = kindFor(target);
    const file = kind ? describeFile(target, kind, new Date()) : undefined;
    return { name: path.basename(target), folder: path.basename(path.dirname(target)), ...(file ? { file } : {}) };
  }

  // One print at a time: stacked system dialogs get lost.
  let printing = false;

  // Make a PDF and show the print dialog; if it cannot show, offer the PDF as a file.
  async function printDocument(sender: OfficeSender, reg: Sessions, s: OfficeSession, a: Record<string, unknown>): Promise<{ saved?: { name: string; folder: string } }> {
    if (printing) throw new Error(MSG.printing);
    printing = true;
    try {
      const run = commandsFor(reg);
      const pdf = await run.printPdf(s.token, a.json);
      let outcome: PrintOutcome;
      try {
        const print = deps.printPdf ?? (await import('./office-print')).printPdf;
        outcome = await print(pdf.file);
      } catch (e) {
        log('WARN', 'Office', 'print window failed', errorKind(e));
        outcome = { failed: 'other' };
      } finally {
        // The offer below makes its own file.
        await pdf.dispose();
      }
      if (outcome === 'printed' || outcome === 'cancelled') return {};
      log('WARN', 'Office', 'printing could not be shown', { reason: outcome.failed });
      let chosen: string | null | { refused: string };
      try {
        const offer = deps.offerPdf ?? (await import('./office-print')).offerPdf;
        if (!(await offer(sender, outcome.failed === 'no-printer' ? MSG.noPrinter : MSG.couldNotPrint))) return {};
        const pick = deps.pickSaveTarget ?? (await import('./office-dialogs')).pickSaveTarget;
        const base = path.basename(s.path, path.extname(s.path));
        chosen = await pick(sender, { filters: [{ name: 'PDF', extensions: ['pdf'] }], folder: path.dirname(s.path), name: base, ext: path.extname(s.path).slice(1).toLowerCase() });
      } catch (e) {
        log('WARN', 'Office', 'print fallback dialog failed', errorKind(e));
        return {};
      }
      if (chosen === null) return {};
      if (typeof chosen === 'object') throw new Error(chosen.refused);
      // A workbook's range goes along; a page list is print-only.
      await run.saveAs(s.token, chosen, { json: a.json });
      return { saved: { name: path.basename(chosen), folder: path.basename(path.dirname(chosen)) } };
    } finally {
      printing = false;
    }
  }

  async function close(sender: OfficeSender, token: unknown): Promise<void> {
    if (typeof token !== 'string') return;
    const reg = deps.getSessions();
    // Only the asking window's documents.
    if (!reg || reg.get(token)?.senderId !== sender.id) return;
    const mine = opens.get(sender.id);
    const left = (mine?.get(token) ?? 1) - 1;
    if (left > 0) { mine!.set(token, left); return; }
    mine?.delete(token);
    await reg.close(token);
    if (sender.single) forgetPhoneRecord(token);
  }

  async function saveCopy(sender: OfficeSender, token: unknown, mode: unknown, data?: unknown): Promise<OfficeSaveCopyResult> {
    // A kept editor's bytes: copied, never saved. Bad types are refused, or another editor's working copy would be
    // written instead.
    if (data !== undefined && typeof data !== 'string' && !utilTypes.isUint8Array(data) && !utilTypes.isAnyArrayBuffer(data)) return { ok: false, message: MSG.refused };
    const bin = data as EditorBinData | undefined;
    const reg = deps.getSessions();
    const s = typeof token === 'string' ? reg?.get(token) : undefined;
    if (!reg || !s || s.senderId !== sender.id) return { ok: false, message: MSG.refused };
    const run = commandsFor(reg);
    if (mode === 'release') { await run.releaseKeptMedia(s.token); return { ok: true, released: true }; }
    if (mode === 'check') return { ok: true, possible: run.canCopy(s.token) };
    if (mode === 'again') {
      try {
        const r = await run.saveCopyAgain(s.token, bin);
        if (!r) return { ok: false, message: MSG.couldNotCopy };
        return { ok: true, folder: path.basename(path.dirname(r.target)), path: r.target, unchanged: r.unchanged };
      } catch (e) {
        return { ok: false, message: e instanceof Error ? e.message : MSG.couldNotCopy };
      }
    }
    const pick = deps.pickCopyTarget ?? (await import('./office-dialogs')).pickCopyTarget;
    const target = await pick(sender, s.path);
    if (!target) return { ok: false, cancelled: true };
    if (typeof target !== 'string') return { ok: false, message: target.refused };
    try {
      await run.saveCopy(s.token, target, bin);
      // Folder name only, never a full path on screen.
      return { ok: true, folder: path.basename(path.dirname(target)), path: target };
    } catch (e) {
      return { ok: false, message: e instanceof Error ? e.message : MSG.couldNotCopy };
    }
  }

  // Keyed on the real path.
  async function listVersions(filePath: unknown): Promise<OfficeVersion[]> {
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) return [];
    const real = await fsp.realpath(filePath).catch(() => filePath);
    try {
      return await versions.list(deps.userData, real);
    } catch (e) {
      // Rejected, so the window says "couldn't load", never "no versions".
      log('ERROR', 'Office', 'office:versions could not read the kept versions', errorKind(e));
      throw new Error("Office couldn't load the versions of this file.");
    }
  }

  // Restore. Open documents go through their queue: pending saves land first, later ones are refused until the editor
  // reloads (office:changed).
  async function restoreVersion(sender: OfficeSender, filePath: unknown, id: unknown): Promise<{ ok: true } | { ok: false; message: string }> {
    const reg = await isReady();
    if (!reg) return { ok: false, message: MSG.unavailable };
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath) || typeof id !== 'string') return { ok: false, message: MSG.couldNotRestore };
    let realPath: string;
    try {
      const auth = await authorizeArtifactWrite({ projectRoot: path.dirname(filePath), fullPath: filePath, mustStayInRoot: false });
      if (!auth.ok) {
        if (auth.error === 'protected-path') return { ok: false, message: MSG.changeProtected };
        if (auth.error === 'needs-confirm') return { ok: false, message: MSG.changeNeedsConfirm };
        return { ok: false, message: MSG.folderGone };
      }
      realPath = auth.realPath;
    } catch (e) {
      log('ERROR', 'Office', 'office:restore could not check the file', errorKind(e));
      return { ok: false, message: MSG.couldNotRestore };
    }
    if (formatFor(realPath) === null) return { ok: false, message: MSG.unsupported };
    const s = reg.byPath(realPath);
    // That window would keep editing the old document.
    if (s && s.senderId !== sender.id) return { ok: false, message: MSG.openElsewhere };
    if (!s && reg.inUse(realPath)) return { ok: false, message: MSG.stillSaving };
    const work = () => versions.restore(deps.userData, realPath, id);
    // Held so an open starting now loads the restored file.
    if (!s) {
      const r = await reg.holdWhile(realPath, work);
      if (r.ok) pruner?.request(); // the before-restore copy counts toward the 1 GB too
      if (r.ok) await discardRecoveryFor(realPath).catch(() => {});
      return r;
    }
    let r: { ok: true } | { ok: false; message: string };
    try {
      const run = commandsFor(reg);
      // Set pictures aside in the same queue turn, before a reload replaces <temp>/media.
      r = await run.exclusive(s.token, async () => {
        const res = await work();
        if (res.ok) await run.keepMedia(s.token).catch((e) => log('WARN', 'Office', 'keeping pictures for a kept editor failed', errorKind(e)));
        return res;
      }, (x) => x.ok);
    } catch (e) {
      log('WARN', 'Office', 'office:restore did not run', errorKind(e));
      return { ok: false, message: MSG.couldNotRestore };
    }
    if (r.ok) {
      pruner?.request(); // the before-restore copy counts toward the 1 GB too
      await discardRecoveryFor(realPath).catch(() => {});
      try { sender.send?.('office:changed', { path: realPath, token: s.token }); } catch { /* the window is going */ }
    }
    return r;
  }


  /** A refusal carrying the sentence to show. */
  class Refused extends Error {}

  /** Same boundary as open/restore. */
  async function authorizeChange(p: string): Promise<{ ok: true; realPath: string } | { ok: false; message: string; missing?: boolean }> {
    const auth = await authorizeArtifactWrite({ projectRoot: path.dirname(p), fullPath: p, mustStayInRoot: false });
    if (auth.ok) return { ok: true, realPath: auth.realPath };
    if (auth.error === 'protected-path') return { ok: false, message: MSG.changeProtected };
    if (auth.error === 'needs-confirm') return { ok: false, message: MSG.changeNeedsConfirm };
    return { ok: false, message: MSG.folderGone, missing: true };
  }

  function fsSentence(e: unknown, what: 'rename' | 'copy'): string {
    if (e instanceof Refused) return e.message;
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return MSG.cantFind;
    if (code === 'EACCES' || code === 'EPERM') return what === 'rename' ? MSG.renamePermission : MSG.copyPermission;
    if (code === 'EROFS') return what === 'rename' ? MSG.renameReadOnly : MSG.copyReadOnly;
    if (code === 'ENOSPC' && what === 'copy') return MSG.copyDiskFull;
    log('ERROR', 'Office', `office:${what === 'rename' ? 'rename' : 'duplicate'} failed`, errorKind(e));
    return what === 'rename' ? MSG.couldNotRename : MSG.couldNotCopyFile;
  }

  /** The file as Home lists it, dated by when it last changed. */
  async function describeNow(real: string): Promise<OfficeFile> {
    const info = await fsp.stat(real);
    return describeFile(real, kindFor(real) ?? 'document', info.mtime);
  }

  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

  /** A symlink row is renamed or copied as the link; its target keeps its name. */
  async function rowPath(given: string, realTarget: string): Promise<{ at: string; isLink: boolean }> {
    const isLink = await fsp.lstat(given).then((i) => i.isSymbolicLink(), () => false);
    if (!isLink) return { at: realTarget, isLink };
    return { at: path.join(await fsp.realpath(path.dirname(given)), path.basename(given)), isLink };
  }

  async function renameFile(filePath: unknown, newName: unknown): Promise<{ ok: true; file: OfficeFile } | { ok: false; message: string }> {
    const reg = await isReady();
    if (!reg) return { ok: false, message: MSG.unavailable };
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) return { ok: false, message: MSG.couldNotRename };
    try {
      const old = await authorizeChange(filePath);
      if (!old.ok) return { ok: false, message: old.missing ? MSG.cantFind : old.message };
      const realOld = old.realPath;
      // The channel takes any path: Office files only.
      if (!(await fsp.stat(realOld)).isFile() || kindFor(realOld) === null) return { ok: false, message: MSG.cantFind };
      const { at: shown, isLink } = await rowPath(filePath, realOld);
      if (kindFor(shown) === null) return { ok: false, message: MSG.cantFind };
      const problem = nameProblem(newName, path.basename(shown));
      if (problem) return { ok: false, message: problem };
      const name = newName as string;
      if (name === path.basename(shown)) return { ok: true, file: await describeNow(shown) };
      const realNew = path.join(path.dirname(shown), name);
      // The new NAME can match a protected pattern (.env).
      const dest = await authorizeChange(realNew);
      if (!dest.ok) return { ok: false, message: dest.missing ? MSG.cantFind : dest.message };
      // Refused while open (the editor would recreate the old name); a just-closed tab draining is waited for.
      if (reg.byPath(realOld)) return { ok: false, message: MSG.renameOpen };
      const giveUpAt = Date.now() + 5000;
      while (reg.inUse(realOld) && Date.now() < giveUpAt) await sleep(100);
      if (reg.inUse(realOld)) return { ok: false, message: MSG.renameOpen };
      // Held so no open loads a file mid-move.
      const done = await reg.holdWhile(realOld, async () => {
        try {
          await renameNoClobber(shown, realNew);
        } catch (e) {
          if (e instanceof NameTaken) return { ok: false as const, message: MSG.nameTaken };
          return { ok: false as const, message: fsSentence(e, 'rename') };
        }
        // A link rename moves nothing else: Recent, versions and recovery are keyed by the real file.
        if (isLink) return { ok: true as const };
        // History follows; best effort, the rename already happened.
        if (await versions.moveVersions(deps.userData, realOld, realNew)) pruner?.request();
        await moveRecovery(realOld, realNew);
        return { ok: true as const };
      });
      if (!done.ok) return done;
      const file = await describeNow(realNew);
      if (!isLink) {
        await recent.replaceEntry(deps.userData, [...new Set([realOld, filePath])], file)
          .catch((e) => log('WARN', 'Office', 'Recent could not follow a rename', errorKind(e)));
      }
      folderChanged(path.dirname(filePath), path.dirname(shown));
      return { ok: true, file };
    } catch (e) {
      return { ok: false, message: fsSentence(e, 'rename') };
    }
  }

  async function duplicateFile(filePath: unknown): Promise<{ ok: true; file: OfficeFile } | { ok: false; message: string }> {
    const reg = await isReady();
    if (!reg) return { ok: false, message: MSG.unavailable };
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) return { ok: false, message: MSG.couldNotCopyFile };
    try {
      const old = await authorizeChange(filePath);
      if (!old.ok) return { ok: false, message: old.missing ? MSG.cantFind : old.message };
      const realOld = old.realPath;
      if (!(await fsp.stat(realOld)).isFile() || kindFor(realOld) === null) return { ok: false, message: MSG.cantFind };
      // Copies what is on disk (unsaved edits are not in it).
      const { at: shown } = await rowPath(filePath, realOld);
      if (kindFor(shown) === null) return { ok: false, message: MSG.cantFind };
      const target = await copyBeside(shown, async (candidate) => {
        const a = await authorizeChange(candidate);
        if (!a.ok) throw new Refused(a.missing ? MSG.cantFind : a.message);
        return candidate;
      });
      folderChanged(path.dirname(filePath), path.dirname(shown));
      const file = await describeNow(target);
      // Home shows only Recent and the current project: elsewhere a copy would appear nowhere. Awaited, so the
      // list the page asks for next has it.
      await recent.add(deps.userData, { ...file, at: new Date().toISOString() })
        .catch((e) => log('WARN', 'Office', 'adding a copy to Recent failed', errorKind(e)));
      return { ok: true, file };
    } catch (e) {
      if (e instanceof NameTaken) return { ok: false, message: MSG.tooManyCopies };
      return { ok: false, message: fsSentence(e, 'copy') };
    }
  }

  async function forgetRecent(filePath: unknown): Promise<void> {
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) return;
    // A gone file cannot be resolved.
    const real = await fsp.realpath(filePath).catch(() => filePath);
    await recent.forget(deps.userData, [...new Set([filePath, real])]);
  }

  ipc.handle('office:rename', (_e, filePath, newName) => renameFile(filePath, newName));
  ipc.handle('office:duplicate', (_e, filePath) => duplicateFile(filePath));
  ipc.handle('office:forget-recent', (_e, filePath) => forgetRecent(filePath));

  ipc.handle('office:open', (e, filePath) => open(e.sender, filePath));
  ipc.handle('office:versions', (_e, filePath) => listVersions(filePath));
  ipc.handle('office:restore', (e, filePath, id) => restoreVersion(e.sender, filePath, id));
  ipc.handle('office:save-copy', (e, token, mode, data) => saveCopy(e.sender, token, mode, data));
  ipc.handle('office:invoke', (e, token, cmd, args) => invoke(e.sender, token, cmd, args));
  ipc.handle('office:close', (e, token) => close(e.sender, token));

  async function folderOf(projectRoot: unknown): Promise<string | null> {
    if (typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot)) return null;
    try {
      return (await fsp.stat(projectRoot)).isDirectory() ? projectRoot : null;
    } catch {
      return null;
    }
  }

  // One walk per folder, at most MAX_WALKS; a hung walk is shared, not restarted. A create marks it stale.
  // owed: an answer went out before the walk finished, so its full list is kept for the next ask (or a slow folder
  // would be walked from the start every time).
  interface RunningWalk { walk: ProjectWalk; stale: boolean; owed: boolean; doneAt?: number }
  const walks = new Map<string, RunningWalk>();
  let realWalks = 0;
  function walkFor(folder: string): RunningWalk | null {
    const cur = walks.get(folder);
    if (cur && !cur.stale && (cur.doneAt === undefined || Date.now() - cur.doneAt < HELD_WALK_MS)) return cur;
    if (realWalks >= MAX_WALKS) {
      log('WARN', 'Office', 'project list skipped: other project folders are still being read', { running: realWalks });
      return null;
    }
    const entry: RunningWalk = { walk: startWalk(folder, { fs: deps.walkFs }), stale: false, owed: false };
    walks.set(folder, entry);
    realWalks++;
    void entry.walk.done.then(() => {
      realWalks--;
      if (walks.get(folder) !== entry) return;
      if (entry.owed) entry.doneAt = Date.now(); else walks.delete(folder);
    });
    return entry;
  }
  async function projectListFor(folder: string): Promise<{ files: OfficeFile[]; partial?: 'reading' | 'capped' }> {
    const entry = walkFor(folder);
    if (!entry) return { files: [], partial: 'reading' };
    const files = await answerBy(entry.walk, deps.walkDeadlineMs);
    if (!entry.walk.finished()) { entry.owed = true; return { files, partial: 'reading' }; }
    if (walks.get(folder) === entry) walks.delete(folder);
    return { files, ...(entry.walk.capped() ? { partial: 'capped' as const } : {}) };
  }
  function folderChanged(...dirs: string[]): void {
    for (const d of dirs) { const w = walks.get(d); if (w) w.stale = true; }
  }

  // The renderer asks for Recent and the project list separately so a slow drive never blocks Recent.
  async function status(projectRoot: unknown): Promise<OfficeStatus> {
    if (!(await isReady())) return { available: false, recent: [], project: null };
    const folder = await folderOf(projectRoot);
    // Rejects only on a real read error, so the screen shows Retry, not an empty Recent.
    const [list, found] = await Promise.all([recent.list(deps.userData), folder ? projectListFor(folder) : null]);
    return { available: true, recent: list, project: folder && found ? { name: path.basename(folder), ...found } : null };
  }

  async function create(kind: unknown, projectRoot: unknown): Promise<{ ok: true; file: OfficeFile } | { ok: false; message: string }> {
    if (!(await isReady())) return { ok: false, message: MSG.unavailable };
    if (!isOfficeKind(kind)) return { ok: false, message: MSG.couldNotCreate };
    const toDocuments = projectRoot === null || projectRoot === undefined;
    const wanted = toDocuments ? deps.documents : projectRoot;
    // Documents may not exist yet; a removed project folder is not recreated.
    if (toDocuments && typeof wanted === 'string' && path.isAbsolute(wanted)) {
      await fsp.mkdir(wanted, { recursive: true }).catch((e) => log('WARN', 'Office', 'could not create the Documents folder', errorKind(e)));
    }
    const dir = await folderOf(wanted);
    if (!dir) {
      if (typeof wanted === 'string' && path.isAbsolute(wanted)) return { ok: false, message: MSG.createFolderGone };
      return { ok: false, message: MSG.couldNotCreate };
    }
    let realDir: string;
    try {
      // A conversation folder can be anywhere: authorize as a save target.
      const auth = await authorizeArtifactWrite({ projectRoot: dir, fullPath: path.join(dir, blankName(kind, 1)), mustStayInRoot: false });
      if (!auth.ok) {
        if (auth.error === 'protected-path') return { ok: false, message: MSG.createProtected };
        if (auth.error === 'needs-confirm') return { ok: false, message: MSG.createNeedsConfirm };
        return { ok: false, message: MSG.createFolderGone };
      }
      realDir = path.dirname(auth.realPath);
    } catch (e) {
      log('ERROR', 'Office', 'office:create could not check the folder', errorKind(e));
      return { ok: false, message: MSG.couldNotCreate };
    }
    try {
      const file = await createBlank(deps.root, kind, realDir);
      folderChanged(dir, realDir);
      return { ok: true, file };
    } catch (e) {
      const code = (e as NodeJS.ErrnoException)?.code;
      if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return { ok: false, message: MSG.createNoPermission };
      log('ERROR', 'Office', 'office:create failed', { error: String(e), code: code ?? null });
      return { ok: false, message: MSG.couldNotCreate };
    }
  }

  async function pick(sender: OfficeSender): Promise<OfficeFile | null> {
    if (!(await isReady())) return null;
    const choose = deps.pickFile ?? (await import('./office-dialogs')).pickOfficeFile;
    return choose(sender);
  }

  ipc.handle('office:status', (_e, projectRoot) => status(projectRoot));
  ipc.handle('office:create', (_e, kind, projectRoot) => create(kind, projectRoot));
  ipc.handle('office:pick', (e) => pick(e.sender));
}
