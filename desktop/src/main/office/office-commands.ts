import { constants as fsc, promises as fsp } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { types as utilTypes } from 'node:util';
import { EDITOR_BIN_MAX_BYTES, OFFICE_MAX_BYTES } from '../../shared/office-types';
import { renameReplacing } from '../artifacts/cas-write';
import { noteOwnWrite } from '../artifacts/project-watcher';
import { authorizeArtifactWrite } from '../artifacts/write-authorization';
import { log } from '../logger';
import { acceptHeldRecovery, beforeBinReplaced, beginRecovery, closeRecovery, discardHeldRecovery, discardRecovery, discardRecoveryOwnedBy, loadRecovery, markRecoverySaved, passOnRecovery, recordChanges, recoveryCandidates, recoveryRev } from './office-recovery';
import { forgetPhoneRecord, isPhoneSession, phoneRecordSettled, recordForPhone, takePhoneRecord } from './office-phone-record';
import type { createSessions, OfficeSession } from './office-sessions';
import { convert as realConvert, exportFormatFor, exportParams, FORMAT, formatFor, pdfFontData as realPdfFontData, printParams, X2T_TIMEOUT_MS, X2tError } from './x2t';

// The only names the editor's bridge may ask for; anything else is refused.
export const OFFICE_COMMANDS: ReadonlySet<string> = new Set([
  'js_log', 'get_current_path', 'set_window_title', 'set_document_modified', 'recent_files_state',
  'set_recent_files_enabled', 'clear_recent_files', 'get_system_fonts', 'list_user_dictionaries', 'recovery_begin',
  'recovery_end', 'recovery_mark_saved', 'recovery_candidates', 'recovery_load', 'recovery_discard', 'open_file',
  'write_editor_bin', 'save_file', 'save_changes', 'convert_for_insert', 'force_close',
  // office-ipc.ts answers it (needs the asking window); returns handles, never paths.
  'open_dialog',
  // Save As / Download / PDF, answered by office-ipc.ts.
  'save_dialog', 'save_file_as',
  // Answered by office-ipc.ts; printPdf below makes the PDF.
  'print_document',
  // The strip's answer to kept edits (office-recovery.ts), sent by YouCoded's page.
  'recovery_accept_held', 'recovery_discard_held',
  // Editor settings; see editor-settings.ts.
  'save_editor_settings',
]);

const MSG = {
  tooLarge: "This file is larger than 200 MB, which Office can't open.",
  protected: "Office can't open files in this protected folder.",
  needsConfirm: "Office can't open settings files like this one yet.",
  notFound: "Office can't find this file.",
  unsupportedOpen: "Office can't open this kind of file.",
  unsupportedSave: "Office can't save this kind of file.",
  notADocument: "Office couldn't save this file.",
  binTooLarge: 'This document has grown too large for Office to save.',
  closing: 'Office is closing.',
  notContinued: 'Your computer no longer has what it needs to save this. Copy your changes somewhere safe, then open the file again.',
  restored: 'This file was restored from a kept version, so Office is reloading it.',
  copyRefused: "Office can't save a copy there. Choose another folder.",
  copyNothing: 'There are no changes to save a copy of yet.',
  copyOpen: 'That file is open in Office. Close it or choose another name.',
  saveAsSelf: "That's the file you're editing. Choose another name.",
  printSelection: "Office can't print only the selected part. Print the whole document, or choose its pages.",
  // Saving anyway would recreate a deleted or renamed file.
  movedAway: 'This file is no longer where Office opened it — it was moved, renamed or deleted. Save a copy to keep your changes.',
  // A save writes a hidden folder beside the file first.
  folderLocked: "Office can't save in this file's folder because it isn't allowed to add files there. Save a copy to keep your changes.",
  replaceBlocked: "Office couldn't replace this file. If it's open in another program, close it there and try again.",
  refused: 'refused',
} as const;

// Only these messages may reach the editor; other errors can name paths and are replaced.
class OfficeUserError extends Error {
  /** Expected (quit in progress), so not logged. */
  quiet: boolean;
  constructor(message: string, quiet = false) {
    super(message);
    this.quiet = quiet;
  }
}
const userError = (m: string, quiet = false) => new OfficeUserError(m, quiet);

// After quit starts, no new work; a save still translating abandons its copy.
let closing = false;

export function stopOfficeCommands(): void {
  closing = true;
}

// Closing a tab removes the temp folder, so close waits for the document's queue (capped); a later save gives up
// before its rename.
const closedSessions = new WeakSet<OfficeSession>();
// Lets a close that stops waiting kill that document's x2t.
const aborts = new WeakMap<OfficeSession, AbortController>();
function abortOf(s: OfficeSession): AbortController {
  let a = aborts.get(s);
  if (!a) aborts.set(s, (a = new AbortController()));
  return a;
}
const isClosing = (s: OfficeSession) => closing || closedSessions.has(s);

// After a restore the editor still holds the OLD document, so its saves are refused until it reloads (open_file).
// Quietly: the renderer is already remounting it.
const replaced = new WeakSet<OfficeSession>();

/**
 * A close waits as long as x2t's own limit: killing a slow save loses edits the renderer counted as saved. Quit caps
 * at 5 s; a stopped save leaves the file, and edits stay in the recovery journal.
 */
export const CLOSE_DRAIN_MS = X2T_TIMEOUT_MS + 5_000;

/**
 * Wait (up to capMs) for the document's queue, then refuse the rest. Called after the session is out of get() and
 * before its temp folder is removed.
 */
export async function drainSession(s: OfficeSession, capMs = CLOSE_DRAIN_MS): Promise<void> {
  const q = queues.get(s);
  if (q) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([q.tail, new Promise<void>((r) => (timer = setTimeout(r, capMs)))]);
    clearTimeout(timer);
  }
  closedSessions.add(s);
  // Stop a translation still running past the cap.
  abortOf(s).abort();
  // After the drain: the journal goes if the file holds every edit, else is kept for the next open.
  await closeRecovery(s);
  await phoneRecordSettled(s);
}

// One command at a time per document: a second save must not replace Editor.bin while x2t reads it.
interface SessionQueue {
  tail: Promise<unknown>;
  /** Later saves join it (see save below). */
  pendingSave: Promise<unknown> | null;
}
const queues = new WeakMap<OfficeSession, SessionQueue>();
// The recovery revision Editor.bin holds.
const binRev = new WeakMap<OfficeSession, number>();
// What awaitIdle() waits for.
const inflight = new Set<Promise<unknown>>();

function queueOf(s: OfficeSession): SessionQueue {
  let q = queues.get(s);
  if (!q) {
    q = { tail: Promise.resolve(), pendingSave: null };
    queues.set(s, q);
  }
  return q;
}

function enqueue<T>(s: OfficeSession, run: () => Promise<T>): Promise<T> {
  const q = queueOf(s);
  // Re-check when its turn comes: quit may have started since it was queued.
  const guarded = () => (isClosing(s) ? Promise.reject(userError(MSG.closing, true)) : run());
  // One failed command must not wedge the queue.
  const p = q.tail.then(guarded, guarded);
  q.tail = p.catch(() => undefined);
  inflight.add(p);
  const done = () => void inflight.delete(p);
  p.then(done, done);
  return p;
}

/** Quit waits on this (capped) before removing session temp folders. */
export async function awaitIdle(): Promise<void> {
  while (inflight.size > 0) await Promise.allSettled([...inflight]);
}

// The editor's log text can quote the document and desktop.log goes into bug reports, so only length, a known JS error
// kind and script:line are written.
const SAFE_ERROR_KINDS = ['TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'EvalError', 'URIError', 'AggregateError', 'DOMException', 'QuotaExceededError'];
// An allow-list, not a pattern: a document word can look like a script position.
const EDITOR_SCRIPTS = new Set(['sdk-all.js', 'sdk-all-min.js', 'app.js', 'code.js', 'AllFonts.js', 'yc-bridge.js', 'yc-early.js', 'yc-comments.js']);
// Bounds the scan of a huge message.
const LOG_SCAN_CHARS = 4000;
export function editorLogFacts(msg: string): Record<string, unknown> {
  const head = msg.slice(0, LOG_SCAN_CHARS);
  const kinds = SAFE_ERROR_KINDS.filter((k) => head.includes(k));
  // From "at fn (office://TOKEN/path/sdk-all.js:12:34)" keep "sdk-all.js:12:34".
  const where = [...head.matchAll(/([A-Za-z0-9_.-]{1,60}\.js):(\d{1,8}):(\d{1,8})/g)]
    .filter((m) => EDITOR_SCRIPTS.has(m[1])).slice(0, 5).map((m) => `${m[1]}:${m[2]}:${m[3]}`);
  return { source: 'editor', length: msg.length, errorKinds: kinds, where };
}

// Privacy, as editorLogFacts: x2t's stderr can quote the document, so only exit code, length and these fixed markers
// are logged.
const CONVERTER_MARKERS = [
  'out of memory', 'terminate called', 'std::bad_alloc', 'std::exception', 'Uncaught', 'TypeError', 'ReferenceError',
  'RangeError', 'SyntaxError', 'System error', 'validity error', 'stream corrupt', 'Failed to parse', 'USAGE:',
];
export function converterLogFacts(e: X2tError): Record<string, unknown> {
  // Head and tail only: output can be 64 MB.
  const t = e.stderr;
  const scan = t.length > 2 * LOG_SCAN_CHARS ? `${t.slice(0, LOG_SCAN_CHARS)}\n${t.slice(-LOG_SCAN_CHARS)}` : t;
  return { exit: e.code, outputLength: t.length, markers: CONVERTER_MARKERS.filter((m) => scan.includes(m)) };
}

// A specific message only where the cause is certain; the raw error goes to the log, never the frame.
function toEditorError(e: unknown, cmd: string, filePath: string): Error {
  if (e instanceof OfficeUserError) {
    if (!e.quiet) log('WARN', 'Office', `${cmd} refused: ${e.message}`);
    return new Error(e.message);
  }
  const err = e as NodeJS.ErrnoException;
  log('ERROR', 'Office', `${cmd} failed`, {
    error: String(e),
    code: err?.code ?? null,
    converter: e instanceof X2tError ? converterLogFacts(e) : undefined,
  });
  const verb = cmd === 'open_file' ? 'open' : cmd === 'save_file' || cmd === 'save_copy' || cmd === 'save_file_as' ? 'save' : null;
  if (e instanceof X2tError) {
    if (e.code === 'timeout') return new Error('This file took too long to convert, so Office stopped.');
  } else if (verb) {
    if (err?.code === 'EACCES' || err?.code === 'EPERM') return new Error(`Office doesn't have permission to ${verb} this file.`);
    if (err?.code === 'ENOSPC') return new Error(`The disk is full, so Office couldn't ${verb} this file.`);
    if (verb === 'save' && err?.code === 'EROFS') return new Error("This file is on a read-only disk, so Office couldn't save it.");
    // Only when the ENOENT names the document itself, not a temp folder.
    if (err?.code === 'ENOENT' && err.path === filePath) return new Error(MSG.notFound);
  } else if (cmd === 'write_editor_bin') {
    if (err?.code === 'ENOSPC') return new Error("The disk is full, so Office couldn't save this file.");
    // The failing write is Office's working copy, so no "permission" wording.
    return new Error("Office couldn't save this file.");
  }
  if (cmd === 'print_document') return new Error("Office couldn't get this document ready to print.");
  return new Error(verb ? `Office couldn't ${verb} this file.` : "Office couldn't finish that.");
}

/** base64 text (older add-ons) or raw bytes (add-ons advertising 'binBytes'). */
export type EditorBinData = string | Uint8Array | ArrayBuffer;

/**
 * Frame data to bytes, size-capped before allocating; null if neither form. Raw bytes avoid building ~140 MB of base64
 * (froze the app). A view, not a copy.
 */
export function editorBinBytes(data: unknown, max: number): Buffer | null {
  if (typeof data === 'string') {
    // Checked before decoding; base64 decodes to 3/4 of its length.
    if ((data.length * 3) / 4 > max) throw userError(MSG.binTooLarge);
    return Buffer.from(data, 'base64');
  }
  if (utilTypes.isUint8Array(data)) {
    if (data.byteLength > max) throw userError(MSG.binTooLarge);
    return Buffer.from(data.buffer as ArrayBuffer, data.byteOffset, data.byteLength);
  }
  if (utilTypes.isAnyArrayBuffer(data)) {
    if (data.byteLength > max) throw userError(MSG.binTooLarge);
    return Buffer.from(data as ArrayBuffer, 0, data.byteLength);
  }
  return null;
}

/** "Save a copy…" for a failed save. */
export interface OfficeCopyRunner {
  /** False with no edited Editor.bin, or when translation itself failed (a copy would fail too). */
  canCopy(token: string): boolean;
  /**
   * Never touches the original. bin: translate these bytes without storing them as Editor.bin (an editor kept after a
   * restore must not feed any save).
   */
  saveCopy(token: string, target: string, bin?: EditorBinData): Promise<void>;
  /** Rewrite the last copy if the bytes changed; null = no copy yet. */
  saveCopyAgain(token: string, bin?: EditorBinData): Promise<{ target: string; unchanged: boolean } | null>;
  /** Save As / Download / PDF: format from target's extension; the document stays on its file. */
  saveAs(token: string, target: string, options?: SaveAsOptions): Promise<void>;
  /** PDF in a private temp folder for the print window; call dispose after. json: editor print options. */
  printPdf(token: string, json?: unknown): Promise<{ file: string; dispose(): Promise<void> }>;
}
/** Checked by x2t.ts exportParams. */
export interface SaveAsOptions { text?: unknown; json?: unknown }
/** Work that must not interleave with saves (restore). */
export interface OfficeExclusiveRunner {
  /**
   * Set aside pictures for an editor that keeps typing after a restore. Call inside exclusive work, before a reload
   * rebuilds them.
   */
  keepMedia(token: string): Promise<void>;
  releaseKeptMedia(token: string): Promise<void>;
  /** Whether the file on disk is no longer what this editor opened or last wrote. */
  changedOutside(token: string): Promise<boolean>;
  /** Run work in the document's queue. If replacesFile(result), saves are refused until open_file. */
  exclusive<T>(token: string, work: () => Promise<T>, replacesFile: (result: T) => boolean): Promise<T>;
}
type OfficeRunner = ((token: string, cmd: string, args: Record<string, unknown>) => Promise<unknown>) & OfficeCopyRunner & OfficeExclusiveRunner;

// lastCopy: target and Editor.bin hash, so 'again' can tell whether the bytes changed.
const copyState = new WeakMap<OfficeSession, { edited: boolean; translateFailed: boolean; lastCopy?: { target: string; hash: string } }>();
const copyStateOf = (s: OfficeSession) => {
  let c = copyState.get(s);
  if (!c) copyState.set(s, (c = { edited: false, translateFailed: false }));
  return c;
};
// <temp>/media as of the restore; inside the session temp, so closing removes it.
const keptMedia = new WeakMap<OfficeSession, string>();
let keptMediaSeq = 0;
// The names office-pictures.ts gives inserted pictures.
const INSERTED_PICTURE = /^picture-[0-9a-f]{16}\.[a-z0-9]{1,5}$/;
const hashFile = async (file: string) => createHash('sha256').update(await fsp.readFile(file)).digest('hex');

export function createOfficeCommands(deps: {
  root: string;
  sessions: ReturnType<typeof createSessions>;
  /** changedOutside: the bytes being overwritten are someone else's work; always keep them. */
  onSaved?(s: OfficeSession, beforeBytes: Buffer | null, changedOutside?: boolean): Promise<void>;
  onOpened?(s: OfficeSession): Promise<void>;
  /** The previous file is read only when this is true. */
  wantsBefore?(s: OfficeSession): boolean;
  /** Test seam: the translator. */
  convert?: typeof realConvert;
  /** Test seam: the PDF font list. */
  pdfFontData?: typeof realPdfFontData;
  /** Test seam: a small size limit. */
  editorBinMaxBytes?: number;
}): OfficeRunner {
  const convert = deps.convert ?? realConvert;
  // A fake translator must not run the real x2t for font data.
  const pdfFontData = deps.pdfFontData ?? (deps.convert ? async () => '' : realPdfFontData);
  const binMax = deps.editorBinMaxBytes ?? EDITOR_BIN_MAX_BYTES;
  const editorBin = (s: OfficeSession) => path.join(s.temp, 'Editor.bin');
  // Not the session temp: that is served to the editor, and the unpacked document must not be.
  const jobsBase = (s: OfficeSession) => path.dirname(s.temp);

  // Re-checked on open, save and before rename: a symlink swap could put the file in a protected folder.
  async function authorize(s: OfficeSession): Promise<void> {
    const r = await authorizeArtifactWrite({ projectRoot: path.dirname(s.path), fullPath: s.path, mustStayInRoot: false });
    if (r.ok) return;
    if (r.error === 'protected-path') throw userError(MSG.protected);
    // No confirm step here yet, so refuse.
    if (r.error === 'needs-confirm') throw userError(MSG.needsConfirm);
    throw userError(MSG.notFound);
  }

  // asBytes: the frame takes raw bytes instead of base64.
  async function openFile(s: OfficeSession, asBytes = false): Promise<string | Uint8Array> {
    await authorize(s);
    if (formatFor(s.path) === null) throw userError(MSG.unsupportedOpen);
    const info = await fsp.stat(s.path).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') throw userError(MSG.notFound);
      throw e;
    });
    if (info.size > OFFICE_MAX_BYTES) throw userError(MSG.tooLarge);
    // Stamped BEFORE reading: a change during the read then counts as outside (one extra kept copy).
    s.knownStamp = { size: info.size, mtimeMs: info.mtimeMs };
    // x2t reports unreadable only as an exit code; this gives a real EACCES.
    await fsp.access(s.path, fsc.R_OK);
    // Safe here: no save of this document is running.
    sweepStaleSaveDirsSoon(path.dirname(s.path), path.basename(s.path));
    // x2t writes pictures to <temp>/media, which the editor is served; drop the previous translation's.
    await fsp.rm(path.join(s.temp, 'media'), { recursive: true, force: true });
    await fsp.rm(editorBin(s), { force: true });
    // A 0-byte file (made by a file manager or a script) is not a document the translator can read: it opens as
    // the blank of its type, and the first save writes a real file.
    const source = info.size === 0 ? path.join(deps.root, 'templates', `blank${path.extname(s.path).toLowerCase()}`) : s.path;
    await convert(deps.root, source, editorBin(s), FORMAT.bin, jobsBase(s), abortOf(s).signal);
    const raw = await fsp.readFile(editorBin(s));
    const b64: string | Uint8Array = asBytes ? new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength) : raw.toString('base64');
    // The editor now holds the file on disk: saves resume, into the file itself.
    replaced.delete(s);
    s.continues = undefined;
    if (deps.onOpened) {
      // A failed "opened" version must not stop the open. Awaited on purpose: it must be written before any save can
      // replace the file.
      await deps.onOpened(s).catch((e) => log('WARN', 'Office', 'onOpened failed', { error: String(e) }));
    }
    await recordForPhone(s);
    return b64;
  }

  // A phone's editor still holds a document whose session ended: this one is made ready for that editor's saves. The file
  // may hold someone else's work by now, and is then left alone (saveBeside).
  async function continueFrom(s: OfficeSession, token: string): Promise<string> {
    await authorize(s);
    const stamp = await takePhoneRecord(s, token);
    if (!stamp) throw userError(MSG.notContinued);
    await fsp.rm(editorBin(s), { force: true });
    const now = await fsp.stat(s.path);
    s.knownStamp = stamp;
    s.continues = { token, changed: now.size !== stamp.size || now.mtimeMs !== stamp.mtimeMs };
    replaced.delete(s);
    // This session may end unsaved too, so what the old one kept follows the editor, not the token.
    await passOnRecovery(s.path, token, s.token);
    await recordForPhone(s);
    return 'ok';
  }

  /** What the ended session kept is in a file now. */
  async function continued(s: OfficeSession): Promise<void> {
    if (s.continues!.token === s.token) { markRecoverySaved(s, binRev.get(s) ?? 0); return; } // this session's own journal and record go on
    await discardRecoveryOwnedBy(s.path, s.token);
    forgetPhoneRecord(s.continues!.token);
  }

  async function saveBeside(s: OfficeSession): Promise<string> {
    const c = s.continues!;
    // The copy is a file like any other: someone may have opened, changed or removed it since.
    if (c.copy) {
      const now = await fsp.stat(c.copy).catch(() => null); // benign: gone, so the next save makes a new one
      if (!now || !c.copyStamp || now.size !== c.copyStamp.size || now.mtimeMs !== c.copyStamp.mtimeMs || deps.sessions.inUse(await fsp.realpath(c.copy))) c.copy = undefined;
    }
    if (!c.copy) {
      const { dir, name, ext } = path.parse(s.path);
      for (let n = 1; !c.copy; n++) {
        const target = path.join(dir, `${name} (copy from phone${n > 1 ? ` ${n}` : ''})${ext}`);
        if (!(await fsp.lstat(target).then(() => true, () => false))) c.copy = target;
      }
    }
    await saveCopyFile(s, c.copy);
    const written = await fsp.stat(c.copy).catch(() => null); // benign: no stamp, so the next save makes a new one
    c.copyStamp = written ? { size: written.size, mtimeMs: written.mtimeMs } : undefined;
    await continued(s);
    return `copy:${path.basename(c.copy)}`;
  }

  async function writeEditorBin(s: OfficeSession, data: Buffer, rev: number): Promise<string> {
    // A half-written Editor.bin would be saved over the user's file.
    const tmp = `${editorBin(s)}.part`;
    try {
      await fsp.writeFile(tmp, data);
      // The recovery journal's starting point.
      await beforeBinReplaced(s);
      await fsp.rename(tmp, editorBin(s));
      binRev.set(s, rev);
      copyStateOf(s).edited = true;
    } catch (e) {
      // Editor.bin is now older than the editor, so no copy is offered until a new one lands.
      copyStateOf(s).edited = false;
      // A leftover .part can be 1 GB.
      await fsp.rm(tmp, { force: true }).catch(() => {});
      throw e;
    }
    return 'ok';
  }

  // Crash-recovery open: from the journal's starting point; the editor replays the edits.
  async function recover(s: OfficeSession, id: unknown, asBytes = false): Promise<unknown> {
    await authorize(s);
    sweepStaleSaveDirsSoon(path.dirname(s.path), path.basename(s.path));
    const r = await loadRecovery(s, id, binMax, asBytes);
    // bridge.js then opens the file.
    if (!r) throw userError(MSG.refused, true);
    replaced.delete(s);
    s.continues = undefined;
    // Keep the current file as a version, so recovered edits never cost outside changes.
    if (deps.onOpened) await deps.onOpened(s).catch((e) => log('WARN', 'Office', 'onOpened failed', { error: String(e) }));
    if (isPhoneSession(s)) {
      const st = await fsp.stat(s.path).catch(() => null); // benign: no stamp, so a later return is refused, not guessed
      s.knownStamp = st ? { size: st.size, mtimeMs: st.mtimeMs } : undefined;
      await recordForPhone(s);
    }
    return r;
  }

  // Translate beside the target and rename, so a failure never leaves half a file (same disk; quit's temp cleanup
  // cannot reach it).
  async function saveFile(s: OfficeSession): Promise<string> {
    await authorize(s);
    const fmt = formatFor(s.path);
    if (fmt === null) throw userError(MSG.unsupportedSave);
    if (s.continues?.changed) return saveBeside(s);
    const dir = path.dirname(s.path);
    // The saved file keeps the original's permissions.
    const orig = await fsp.stat(s.path).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return null;
      throw e;
    });
    // Gone since open (renamed or deleted): writing would recreate it at the old name.
    if (!orig && s.knownStamp) throw userError(MSG.movedAway);
    // A read-only file is reported, not replaced.
    if (orig) await fsp.access(s.path, fsc.W_OK);
    const base = path.basename(s.path);
    await sweepStaleSaveDirs(dir, base);
    // Read only when a version will use it. A file changed outside is always kept before overwriting.
    const changedOutside = !!orig && !!s.knownStamp && (orig.size !== s.knownStamp.size || orig.mtimeMs !== s.knownStamp.mtimeMs);
    // A phone has no Versions to go back to, and may have been asleep when the file changed.
    if (changedOutside && isPhoneSession(s)) {
      s.continues = { token: s.continues?.token ?? s.token, changed: true };
      return saveBeside(s);
    }
    let before: Buffer | null = null;
    if (deps.onSaved && (changedOutside || (deps.wantsBefore?.(s) ?? true))) {
      before = await fsp.readFile(s.path).catch((e: NodeJS.ErrnoException) => {
        if (e.code === 'ENOENT') return null;
        throw e;
      });
    }
    // A 0700 folder beside the file: x2t's output has default permissions, and the rename stays atomic. The leading
    // dot hides it from lists and the watcher.
    const priv = await makeSaveDir(dir, base);
    const tmp = path.join(priv, base);
    try {
      try {
        await convert(deps.root, editorBin(s), tmp, fmt, jobsBase(s), abortOf(s).signal);
        copyStateOf(s).translateFailed = false;
      } catch (e) {
        // A copy would fail the same way, so it is not offered.
        copyStateOf(s).translateFailed = true;
        throw e;
      }
      await finishCopy(tmp, orig);
      // Re-check: translation takes seconds.
      await authorize(s);
      // Quit or close gave up on this save: leave the file as it was.
      if (isClosing(s)) throw userError(MSG.closing, true);
      noteOwnWrite(s.path);
      // A retried Windows rename must not land after quit gave up.
      await renameReplacing(tmp, s.path, process.platform, () => isClosing(s)).catch((e: NodeJS.ErrnoException) => {
        // Windows: Word holding the file gives EPERM/EBUSY. A lock is only likely, so say it conditionally.
        if (process.platform === 'win32' && !isClosing(s) && (e?.code === 'EPERM' || e?.code === 'EACCES' || e?.code === 'EBUSY')) throw userError(MSG.replaceBlocked);
        throw e;
      });
      // So the next save does not count our own write as an outside change.
      const written = await fsp.stat(s.path).catch(() => null);
      s.knownStamp = written ? { size: written.size, mtimeMs: written.mtimeMs } : undefined;
      // The file now holds these edits.
      markRecoverySaved(s, binRev.get(s) ?? 0);
      await recordForPhone(s);
      if (s.continues) await continued(s);
    } catch (e) {
      if (isClosing(s)) throw userError(MSG.closing, true);
      throw e;
    } finally {
      await fsp.rm(priv, { recursive: true, force: true }).catch(() => {});
    }
    if (deps.onSaved) {
      // The file IS saved, so a version failure is not a save failure. Awaited so the previous state lands before the
      // next save.
      await deps.onSaved(s, before, changedOutside).catch((e) => log('WARN', 'Office', 'onSaved failed', { error: String(e) }));
    }
    return 'ok';
  }

  // Queued-but-not-started saves collapse into one; a running save is never joined (it may have older bytes), and a
  // write_editor_bin ends the run (enqueueOther).
  function save(s: OfficeSession): Promise<unknown> {
    const q = queueOf(s);
    if (q.pendingSave) return q.pendingSave;
    const p: Promise<unknown> = enqueue(s, () => {
      if (q.pendingSave === p) q.pendingSave = null;
      // Checked at its turn: a save queued after a restore must not land.
      if (replaced.has(s)) return Promise.reject(userError(MSG.restored, true));
      return saveFile(s);
    });
    q.pendingSave = p;
    return p;
  }

  function enqueueOther<T>(s: OfficeSession, run: () => Promise<T>): Promise<T> {
    queueOf(s).pendingSave = null;
    return enqueue(s, run);
  }

  function dispatch(s: OfficeSession, cmd: string, args: Record<string, unknown>): Promise<unknown> {
    switch (cmd) {
      case 'open_file':
        return enqueueOther(s, () => (typeof args.resume === 'string' ? continueFrom(s, args.resume) : openFile(s, args.bytes === true)));
      case 'write_editor_bin': {
        const data = editorBinBytes(args.data, binMax);
        if (data === null) throw userError(MSG.refused);
        // Taken now: the editor keeps sending batches.
        const rev = recoveryRev(s);
        // Old-document bytes must not become Editor.bin while replaced (a kept editor uses saveCopy's bin).
        return enqueueOther(s, () => (replaced.has(s) ? Promise.reject(userError(MSG.restored, true)) : writeEditorBin(s, data, rev)));
      }
      case 'save_file':
        return save(s);
      // save_changes is a batch of edits, journaled outside the save queue so a slow translation cannot delay it past
      // a crash.
      case 'save_changes': {
        const changes = args.changes;
        const d = args.deleteIndex ?? null;
        if (!Array.isArray(changes) || !changes.every((c) => typeof c === 'string') || (d !== null && !Number.isInteger(d))) throw userError(MSG.refused);
        if (changes.reduce((n: number, c: string) => n + c.length, 0) > binMax) throw userError(MSG.refused);
        recordChanges(s, changes, d as number | null);
        void recordForPhone(s); // a picture just inserted
        return Promise.resolve('ok');
      }
      case 'recovery_begin':
        beginRecovery(s, args.docType);
        return Promise.resolve(null);
      case 'recovery_candidates':
        return recoveryCandidates(s);
      case 'recovery_discard':
        return discardRecovery(s).then(() => null);
      case 'recovery_accept_held':
        return acceptHeldRecovery(s);
      case 'recovery_discard_held':
        return discardHeldRecovery(s.path).then(() => null);
      // Queued: it writes the session temp.
      case 'recovery_load':
        return enqueueOther(s, () => recover(s, args.id, args.bytes === true));
    }
    return enqueueOther(s, async () => {
      switch (cmd) {
        case 'js_log': {
          const msg = String(args.msg ?? '');
          if (/error|fail/i.test(msg)) log('WARN', 'Office', 'editor reported a fault', editorLogFacts(msg));
          return null;
        }
        case 'get_current_path':
          // Name only: a full path would tell the frame where the file lives.
          return path.basename(s.path);
        // The renderer tracks "modified" itself.
        case 'set_document_modified':
          return null;
        case 'recent_files_state':
          return { enabled: false, files: [] };
        case 'get_system_fonts':
          return '';
        case 'list_user_dictionaries':
          return { folders: [], refused: [] };
        // Host-owned or unsupported (convert_for_insert); saves are marked in saveFile.
        default:
          return null;
      }
    });
  }

  // "Save a copy…": the same safe path as a save, into a new file. Handed-in bytes go to a private file because other
  // editors of this session share Editor.bin.
  async function withBin<T>(s: OfficeSession, bin: EditorBinData | undefined, work: (file: string) => Promise<T>): Promise<T> {
    if (bin === undefined) return work(editorBin(s));
    const bytes = editorBinBytes(bin, binMax);
    if (bytes === null) throw userError(MSG.refused);
    const dir = await fsp.mkdtemp(path.join(jobsBase(s), 'copy-'));
    try {
      const file = path.join(dir, 'Editor.bin');
      await fsp.writeFile(file, bytes);
      // x2t finds pictures in media/ next to the .bin; a kept editor uses the set put aside at the restore.
      const live = path.join(s.temp, 'media');
      const kept = keptMedia.get(s);
      const noMedia = (e: NodeJS.ErrnoException) => {
        if (e.code !== 'ENOENT') throw e; // a document without pictures has no media folder
      };
      await fsp.cp(kept ?? live, path.join(dir, 'media'), { recursive: true }).catch(noMedia);
      // A kept editor also needs pictures inserted after the restore (live media/, picture-* only). On a name clash
      // the put-aside one wins.
      if (kept) {
        const inserted = (await fsp.readdir(live).catch(() => [] as string[])).filter((n) => INSERTED_PICTURE.test(n));
        if (inserted.length > 0) await fsp.mkdir(path.join(dir, 'media'), { recursive: true });
        for (const n of inserted) {
          await fsp.cp(path.join(live, n), path.join(dir, 'media', n), { force: false, errorOnExist: false }).catch(noMedia);
        }
      }
      return await work(file);
    } finally {
      await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
    }
  }

  // exporting: any format the kind allows, and no "Save a copy again" record.
  async function saveCopyFile(s: OfficeSession, target: string, bin: string = editorBin(s), exporting: SaveAsOptions | false = false): Promise<void> {
    const fmt = exporting ? exportFormatFor(s.path, target) : formatFor(target);
    if (fmt === null || (!exporting && fmt !== formatFor(s.path))) throw userError(MSG.unsupportedSave);
    const auth = await authorizeArtifactWrite({ projectRoot: path.dirname(target), fullPath: target, mustStayInRoot: false });
    if (!auth.ok) throw userError(MSG.copyRefused);
    // A copy must not be a back door around the original's read-only state.
    const real = await fsp.realpath(s.path).catch(() => s.path);
    if (auth.realPath === real) throw userError(exporting ? MSG.saveAsSelf : MSG.copyRefused);
    // Never write over a file open in Office; inUse includes opening and closing ones.
    if (deps.sessions.inUse(auth.realPath)) throw userError(MSG.copyOpen);
    const dir = path.dirname(target);
    const base = path.basename(target);
    sweepStaleSaveDirsSoon(dir, base);
    const priv = await fsp.mkdtemp(path.join(dir, saveDirPrefix(base)));
    const tmp = path.join(priv, base);
    try {
      const hash = exporting ? '' : await hashFile(bin);
      // x2t needs real font files for PDF, or pages come out blank.
      const fonts = fmt === FORMAT.pdf ? await pdfFontData(deps.root, jobsBase(s)) : undefined;
      const params = exporting ? exportParams(fmt, path.extname(s.path).slice(1).toLowerCase(), exporting.text, exporting.json) : undefined;
      await convert(deps.root, bin, tmp, fmt, jobsBase(s), abortOf(s).signal, { allFontsPath: fonts, params });
      await finishCopy(tmp, null, path.extname(target).slice(1).toLowerCase());
      if (!exporting) copyStateOf(s).lastCopy = { target, hash };
      if (isClosing(s)) throw userError(MSG.closing, true);
      const again = await authorizeArtifactWrite({ projectRoot: path.dirname(target), fullPath: target, mustStayInRoot: false });
      if (!again.ok) throw userError(MSG.copyRefused);
      if (again.realPath === real) throw userError(exporting ? MSG.saveAsSelf : MSG.copyRefused);
      if (deps.sessions.inUse(again.realPath)) throw userError(MSG.copyOpen);
      noteOwnWrite(target);
      await renameReplacing(tmp, target, process.platform, () => isClosing(s));
    } finally {
      await fsp.rm(priv, { recursive: true, force: true }).catch(() => {});
    }
  }

  const run = async (token: string, cmd: string, args: Record<string, unknown>) => {
    if (!OFFICE_COMMANDS.has(cmd)) throw new Error(MSG.refused);
    // The session comes only from the token; an editor's path must never reach another file.
    const s = deps.sessions.get(token);
    if (!s) throw new Error(MSG.refused);
    if (closing) throw new Error(MSG.closing);
    try {
      return await dispatch(s, cmd, args);
    } catch (e) {
      throw toEditorError(e, cmd, s.path);
    }
  };
  return Object.assign(run, {
    async keepMedia(token: string): Promise<void> {
      const s = deps.sessions.get(token);
      if (!s) return;
      const prior = keptMedia.get(s);
      const dest = path.join(s.temp, `media-kept-${++keptMediaSeq}`);
      await fsp.cp(path.join(s.temp, 'media'), dest, { recursive: true }).catch(async (e: NodeJS.ErrnoException) => {
        if (e.code !== 'ENOENT') throw e;
        await fsp.mkdir(dest, { recursive: true }); // no pictures: an empty set, never the reloaded one's
      });
      keptMedia.set(s, dest);
      if (prior) await fsp.rm(prior, { recursive: true, force: true }).catch(() => {});
    },
    async releaseKeptMedia(token: string): Promise<void> {
      const s = deps.sessions.get(token);
      if (!s || !keptMedia.get(s)) return;
      // Queued so a release cannot delete pictures a waiting copy needs. Not enqueueOther: it is not an edit and must
      // not affect save joining.
      await enqueue(s, async () => {
        const dir = keptMedia.get(s);
        if (!dir) return;
        keptMedia.delete(s);
        await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
      }).catch(() => { /* the document is closing: its temp folder, set included, goes with it */ });
    },
    async exclusive<T>(token: string, work: () => Promise<T>, replacesFile: (result: T) => boolean): Promise<T> {
      const s = deps.sessions.get(token);
      if (!s) throw new Error(MSG.refused);
      return enqueueOther(s, async () => {
        const r = await work();
        if (replacesFile(r)) replaced.add(s);
        return r;
      });
    },
    async changedOutside(token: string): Promise<boolean> {
      const s = deps.sessions.get(token);
      if (!s) return false;
      // In the document's queue, so a save of ours has recorded its stamp before the two are compared.
      return enqueue(s, async () => {
        const known = s.knownStamp;
        // A restore tells the window itself (office:restore).
        if (!known || replaced.has(s)) return false;
        const now = await fsp.stat(s.path).catch(() => null); // benign: gone or unreadable, so there is nothing to reload; the next save says so
        return !!now && (now.size !== known.size || now.mtimeMs !== known.mtimeMs);
      }).catch(() => false); // benign: the document is closing
    },
    canCopy(token: string): boolean {
      const s = deps.sessions.get(token);
      if (!s) return false;
      const c = copyStateOf(s);
      return c.edited && !c.translateFailed;
    },
    async saveCopyAgain(token: string, bin?: EditorBinData): Promise<{ target: string; unchanged: boolean } | null> {
      const s = deps.sessions.get(token);
      if (!s) throw new Error(MSG.refused);
      const last = copyStateOf(s).lastCopy;
      if (!last) return null;
      // A stale Editor.bin must not be written as current.
      if (bin === undefined && !copyStateOf(s).edited) throw userError(MSG.copyNothing);
      try {
        return await enqueueOther(s, () => withBin(s, bin, async (file) => {
          if ((await hashFile(file)) === last.hash) return { target: last.target, unchanged: true };
          await saveCopyFile(s, last.target, file);
          return { target: last.target, unchanged: false };
        }));
      } catch (e) {
        throw toEditorError(e, 'save_copy', last.target);
      }
    },
    async saveAs(token: string, target: string, options: SaveAsOptions = {}): Promise<void> {
      const s = deps.sessions.get(token);
      if (!s) throw new Error(MSG.refused);
      if (closing) throw new Error(MSG.closing);
      try {
        // Behind the write_editor_bin sent first, so the copy holds exactly those edits.
        await enqueueOther(s, () => (replaced.has(s) ? Promise.reject(userError(MSG.restored, true)) : saveCopyFile(s, target, editorBin(s), options)));
      } catch (e) {
        throw toEditorError(e, 'save_file_as', target);
      }
    },
    async printPdf(token: string, json?: unknown): Promise<{ file: string; dispose(): Promise<void> }> {
      const s = deps.sessions.get(token);
      if (!s) throw new Error(MSG.refused);
      if (closing) throw new Error(MSG.closing);
      const params = printParams(path.extname(s.path).slice(1).toLowerCase(), json);
      if (params === 'selection') throw new Error(MSG.printSelection);
      try {
        // Behind the write_editor_bin Print sends first. Only the translation is queued: the print dialog can stay
        // open for minutes.
        return await enqueueOther(s, async () => {
          if (replaced.has(s)) throw userError(MSG.restored, true);
          // Named after the document because it names the print job.
          const dir = await fsp.mkdtemp(path.join(jobsBase(s), 'print-'));
          const dispose = () => fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
          try {
            const file = path.join(dir, `${path.basename(s.path, path.extname(s.path))}.pdf`);
            const fonts = await pdfFontData(deps.root, jobsBase(s));
            await convert(deps.root, editorBin(s), file, FORMAT.pdf, jobsBase(s), abortOf(s).signal, { allFontsPath: fonts, params });
            await finishCopy(file, null, 'pdf');
            return { file, dispose };
          } catch (e) {
            await dispose();
            throw e;
          }
        });
      } catch (e) {
        throw toEditorError(e, 'print_document', s.path);
      }
    },
    async saveCopy(token: string, target: string, bin?: EditorBinData): Promise<void> {
      const s = deps.sessions.get(token);
      if (!s) throw new Error(MSG.refused);
      if (closing) throw new Error(MSG.closing);
      if (bin === undefined && !copyStateOf(s).edited) throw new Error(MSG.copyNothing);
      try {
        await enqueueOther(s, () => withBin(s, bin, (file) => saveCopyFile(s, target, file)));
      } catch (e) {
        throw toEditorError(e, 'save_copy', target);
      }
    },
  });
}

// Save folders are .<file><MARK><random> beside the file (versions.ts restores through them too).
export const SAVE_DIR_MARK = '.office-save-';
/** Folder names cap at 255 bytes, so a long file name is truncated plus a hash, still matching only its own leftovers. */
const SAVE_DIR_NAME_BYTES = 100;
export function saveDirPrefix(base: string): string {
  if (Buffer.byteLength(base) <= SAVE_DIR_NAME_BYTES) return `.${base}${SAVE_DIR_MARK}`;
  let head = '';
  // Never cut a character.
  for (const ch of base) {
    if (Buffer.byteLength(head + ch) > SAVE_DIR_NAME_BYTES) break;
    head += ch;
  }
  const print = createHash('sha256').update(base).digest('hex').slice(0, 8);
  return `.${head}~${print}${SAVE_DIR_MARK}`;
}

/** EACCES here means the FOLDER refuses new files. */
async function makeSaveDir(dir: string, base: string): Promise<string> {
  try {
    return await fsp.mkdtemp(path.join(dir, saveDirPrefix(base)));
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === 'EACCES' || code === 'EPERM') throw userError(MSG.folderLocked);
    throw e;
  }
}

// Old enough that a live save's folder is never touched.
const STALE_SAVE_DIR_MS = 60 * 60 * 1000;

// A crash leaves a hidden folder holding document content, so open, copy, export and restore sweep in the background
// (never slows or fails them).
const pendingSweeps = new Set<Promise<void>>();
export function sweepStaleSaveDirsSoon(dir: string, base: string): void {
  const p = sweepStaleSaveDirs(dir, base).catch(() => {});
  pendingSweeps.add(p);
  void p.finally(() => pendingSweeps.delete(p));
}
/** Test seam. */
export async function awaitSaveDirSweeps(): Promise<void> {
  while (pendingSweeps.size > 0) await Promise.allSettled([...pendingSweeps]);
}

async function sweepStaleSaveDirs(dir: string, base: string): Promise<void> {
  const prefix = saveDirPrefix(base);
  try {
    const now = Date.now();
    for (const name of await fsp.readdir(dir)) {
      if (!name.startsWith(prefix)) continue;
      const full = path.join(dir, name);
      try {
        const st = await fsp.lstat(full);
        if (st.isDirectory() && now - st.mtimeMs > STALE_SAVE_DIR_MS) await fsp.rm(full, { recursive: true, force: true });
      } catch { /* vanished or unreadable — nothing to sweep */ }
    }
  } catch { /* folder unreadable — skip the sweep */ }
}

// A bad translation must not replace the document: check the signature (zip formats, PDF, RTF; text and CSV only
// non-empty and not a zip/PDF), copy the mode, flush. versions.ts uses it too.
const SIGNATURE: Record<string, string> = { pdf: '%PDF', rtf: '{\\rt' };
export async function finishCopy(file: string, orig: { mode: number; uid: number; gid: number } | null, ext = 'zip'): Promise<void> {
  const fh = await fsp.open(file, 'r+');
  try {
    if (ext === 'txt' || ext === 'csv') {
      const head = Buffer.alloc(4);
      const { bytesRead } = await fh.read(head, 0, 4, 0);
      const sig = head.subarray(0, bytesRead).toString('latin1');
      if (bytesRead === 0 || sig === 'PK\x03\x04' || sig === '%PDF') throw userError(MSG.notADocument);
    } else {
      const want = SIGNATURE[ext] ?? 'PK\x03\x04';
      const head = Buffer.alloc(4);
      const { bytesRead } = await fh.read(head, 0, 4, 0);
      if (bytesRead < 4 || head.toString('latin1') !== want) throw userError(MSG.notADocument);
    }
    if (orig) {
      // benign: a network or FUSE folder can refuse chmod; the mode was only being kept (as atomic-write.ts).
      await fh.chmod(orig.mode & 0o7777).catch(() => {});
      // Best effort: keep owner/group.
      const uid = process.getuid?.();
      if (uid !== undefined) await fh.chown(uid === 0 ? orig.uid : uid, orig.gid).catch(() => {});
    }
    // Or a power cut after rename can leave an empty file.
    await fh.sync();
  } finally {
    await fh.close();
  }
}
