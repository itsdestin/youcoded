// EditorFrame — one open document: the Euro-Office editor on its own sealed origin. Used by the
// Office page and by the file viewers' Edit mode (slim: its own chrome hidden, our one-row bar).
// Only small messages cross the frame, only from this frame's window on this document's origin:
//   editor → host  {yc:'ready'}                 the editor listens for "open-file" now
//                  {yc:'rpc', id, cmd, args}    one request for main (the add-on's __TAURI__ relay)
//                  {type:'yc:office-loaded' | 'yc:office-state' | 'yc:office-esc' | 'yc:office-save-pressed'}
//                  {type:'yc:office-comments-result', id, result}, {type:'yc:office-comments-changed'}
//   host → editor  {yc:'rpc-result', id, result | error}, {yc:'event', name, payload}
//                  {type:'yc:office-theme' | 'yc:office-mode' | 'yc:office-cmd' | 'yc:office-save'}
//                  {type:'yc:office-comments', id, op}   main's comment request (office-comments.ts)
// The host only relays: main re-checks every command and that this window opened the document.
import React, { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { EmptyState, ErrorState, LoadingState } from '../ui';
import type { OfficeBridge, OfficeFile, OfficeSaveCopyResult } from '../../../shared/office-types';
import { OFFICE_MODE_MESSAGE, OFFICE_THEME_MESSAGE, editorFontLinks, readOfficeTheme, watchOfficeTheme } from './office-theme';
import { claimOfficeToken, clearNote, markChanged, markFailed, markNote, markSaved, markSaving, markUnchanged, mergeDuplicateTab, noteCloseFailedWhileHidden, noteCopying, noteRecoverOffer, onCommentsRequest, openCopyBeside, onDocumentReplaced, registerFlush, releaseOfficeToken, returnOfficeToken, saveStateFor, endInline, revealInline } from './office-store';
import type { FlushResult, TokenHolder } from './office-store';
import { ScreenMark } from '../../shoot-mode';
import { isRemoteMode } from '../../platform';
import { useDismissTop } from '../../hooks/use-esc-close';
import { plainMessage } from '../../utils/ipc-error';
import { reportFailure } from '../../utils/report-failure';
import { lostConnection } from '../../remote-office';
import { BugReportPopup, type ReportContext } from '../development/BugReportPopup';

export type OfficeCommand = 'undo' | 'redo' | 'bold' | 'italic' | 'underline' | 'markers' | 'numbering' | 'align-left' | 'align-center' | 'align-right';
export type OfficeCommandState = Partial<Record<OfficeCommand, { on: boolean; enabled: boolean }>>;
/** Text formatting at the caret, as a phone's editor page reports it (office-phone-page.ts). */
export interface OfficeFormat {
  kind?: 'word' | 'cell' | 'slide';
  /** Sheets: shown names by index, and the open one. */
  sheets?: { i: number; name: string }[]; sheet?: number;
  /** Excel's own number-format category (0 General, 1 Number, 4 Currency, 5 Date, 8 Percent). */
  number?: number; fill?: string | null; wrap?: boolean; merged?: boolean;
  /** Slides, counted from 0. */
  slides?: number; slide?: number;
  size?: number; font?: string; style?: string; strike?: boolean;
  /** 1 superscript, 2 subscript. */
  baseline?: number;
  /** 0 right, 1 left, 2 centre, 3 justified. */
  align?: number;
  spacing?: number; color?: string; selected?: boolean;
}
export interface EditorFrameHandle {
  command(cmd: OfficeCommand): void;
  format(op: string, value?: unknown): void;
  focus(): void;
  /** Save now (the strip's Retry after a failed save). */
  save(): void;
  /** Whether "Save a copy…" can succeed for this document (main knows: an edited copy exists
   *  and the failed save did not fail in the translation itself). */
  canSaveCopy(): Promise<boolean>;
  /** Save once more (so main has the newest edits), then write them to a copy the person picks. */
  saveCopy(): Promise<OfficeSaveCopyResult>;
  /** "Close without saving" was confirmed: forget the unsaved changes so a close lets go. */
  discard(): Promise<void>;
  /** "Close and keep changes for later": true once the recovery copy holds them and a close lets go. */
  keepForLater(): Promise<boolean>;
    /** The strip's answer to edits kept for a file that changed since. */
  answerRecoverOffer(recover: boolean): Promise<void>;
}

/** Long enough that typing is one save, short enough that little is lost. Each change restarts it. */
const AUTOSAVE_DELAY_MS = 3_000;
/** The editor freezes while it gathers a big document's bytes (~2 s for a 20 MB workbook), so
 *  autosave waits this many times the last freeze. Close, Done and quit still save at once. */
const AUTOSAVE_FREEZE_FACTOR = 10;
const AUTOSAVE_MAX_DELAY_MS = 20_000;
export const autosaveDelay = (handOverMs: number) =>
  Math.min(AUTOSAVE_MAX_DELAY_MS, Math.max(AUTOSAVE_DELAY_MS, Math.round(handOverMs * AUTOSAVE_FREEZE_FACTOR)));
/** The longest a closing tab waits for its last save. Main still drains a save it already has. */
const CLOSE_SAVE_WAIT_MS = 5_000;
/** Phone: how long a save may ride out a slow or dropped connection. */
const PHONE_SAVE_WAIT_MS = 120_000;
/** Safe to send twice: each replaces what it wrote before. */
const RESENDABLE = new Set(['write_editor_bin', 'save_file', 'open_file']);
async function sendOverPhone(send: () => Promise<unknown>, cmd: string, onLost: () => void): Promise<unknown> {
  const until = Date.now() + PHONE_SAVE_WAIT_MS;
  for (;;) {
    try { return await send(); } catch (e) {
      if (!RESENDABLE.has(cmd) || !lostConnection(e) || Date.now() > until) throw e;
      onLost();
      await new Promise((r) => setTimeout(r, 1_500));
    }
  }
}
/** An asked-for save with no save_file by now failed: the editor can give up without telling us. */
const REQUESTED_SAVE_LIMIT_MS = 60_000;
/** Longer on a phone: a save there may have to ride out a dropped connection (PHONE_SAVE_WAIT_MS). */
const PHONE_REQUESTED_SAVE_LIMIT_MS = 150_000;
const READ_ONLY = 'This file is read-only. Changes can be saved as a copy.';

/** A failed save retries after these pauses, then STOPS and tells the person: a read-only file or
 *  full disk fails every time, each try is a whole save, and a quiet loop hides unsaved work. */
export const SAVE_RETRY_DELAYS_MS = [10_000, 30_000, 60_000];
/** What the strip says once the automatic tries are used up. `reason` is the real failure text,
 *  never an invented cause; the closing "try again" is dropped when the reason already says it. */
export const savedGiveUpMessage = (reason: string) => {
  const why = reason.trim();
  const ask = /try again/i.test(why) ? '' : ' Please try again in a moment.';
  return `Not yet saved: ${why}${ask}`;
};
/** A closing window's wait for its save to reach main. Below main's 1.5 s journal cap
 *  (office-journal-sync.ts), so the answer still counts. */
const JOURNAL_SAVE_HANDOFF_MS = 1_400;
/** A "not modified" this recent that dropped unsaved changes was the start of a Save As. */
const SAVE_AS_START_MS = 5_000;
/** How long after a Save As its trailing "not modified" is ignored. */
const SAVE_AS_END_MS = 2_000;
/** The longest a Save As dialog may keep "not modified" from dropping changes. */
const SAVE_AS_MAX_MS = 10 * 60_000;
const UNFINISHED_CELL = 'A cell has a mistake in its formula. Fix it, then try again.';
const UPDATED_OUTSIDE = 'Updated: this file was changed outside Office.';
/** A restore landed while this editor still held unsaved typing (see onDocumentReplaced below). */
const REPLACED_WHILE_EDITING = 'This file was restored while you had unsaved changes here. Save a copy to keep them.';
/** The editor replayed changes a crash (or a window closed before its save) kept from it. */
const RECOVERED = "Recovered changes that hadn't been saved.";
const RECOVERED_OVER_CHANGE = "Recovered changes that hadn't been saved. The file had changed since; that version is in Versions.";
/** A file panel's editor has no Versions button. */
const RECOVERED_OVER_CHANGE_SLIM = "Recovered changes that hadn't been saved. The file had changed since; open it in Office to see Versions.";
/** Said when the cause is not known, so it comes with Report bug and Diagnose. */
const COULD_NOT_OPEN = "Office couldn't open this file.";


/** The theme as the editor gets it. Its CSP (font-src 'self') blocks the theme's Google
 *  stylesheets, so each goes through the editor origin's font route, which main fetches. */
const editorTheme = (origin: string, paper = false) => {
  const theme = readOfficeTheme();
  // Paper: the editor's surroundings and page outline go white, so the page has no edge inside the pane.
  const tokens = paper ? { ...theme.tokens, canvas: '#ffffff', edge: '#ffffff' } : theme.tokens;
  return { ...theme, tokens, wallpaper: theme.wallpaper && !paper, fontLinks: editorFontLinks(theme.fontLinks, origin) };
};

function officeBridge(): OfficeBridge | undefined {
  return window.claude?.office;
}

// Slim mode draws the frame LARGER than its pane so the pane crops the editor's own scroll bars
// and top gap (it has no setting for them; hiding them leaves empty strips). Sizes are the editor's
// at 100% UI scale. Explicit size because an iframe does not stretch between inset edges.
const SLIM_OVERSCAN: React.CSSProperties = { top: '-1.125rem', left: 0, width: 'calc(100% + 0.875rem)', height: 'calc(100% + 2rem)' };
/** A phone's sheet: nothing cropped at the top, where the formula line is. */
const SHEET_OVERSCAN: React.CSSProperties = { ...SLIM_OVERSCAN, top: 0, height: 'calc(100% + 0.875rem)' };
/** A phone's slide: the editor's own side margins cropped, so the slide nearly fills the width. */
const SLIDE_OVERSCAN: React.CSSProperties = { ...SLIM_OVERSCAN, left: '-0.75rem', width: 'calc(100% + 2.375rem)' };
/** Paper: also crops most of the strip the editor keeps beside the page, so text gets that width. */
const PAPER_OVERSCAN: React.CSSProperties = { ...SLIM_OVERSCAN, left: '-1.25rem', width: 'calc(100% + 3.375rem)' };

export function stripExt(name: string): string {
  return name.replace(/\.(docx|xlsx|pptx|odt|ods|odp|doc|xls|ppt|csv)$/i, '');
}

interface EditorFrameProps {
  file: OfficeFile;
  hidden?: boolean;
  slim?: boolean;
  /** Slim mode: which commands are on / available, for the host's bar. */
  onCommandState?: (s: OfficeCommandState) => void;
  onFormat?: (f: OfficeFormat) => void;
  /** A phone. A Word page fills the pane edge to edge with no paper outline; a sheet shows its formula line. */
  phone?: boolean;
  /** Photo-only mark once the document is drawn. */
  screen?: string;
  /** The tab was closed: save what is unsaved, then call onClosed (at most 5 s later). */
  closing?: boolean;
  onClosed?: () => void;
  /** The close's save failed: the tab stays, its strip showing the reason with Retry. */
  onCloseFailed?: (message: string) => void;
  /** "Save a copy…" landed: the host moves this slot to the copy (same tab / same in-place slot). */
  onSwitchTo?: (copyPath: string, folder: string) => void;
  /** Slim mode: another editor already has this file, so leave edit mode. `inOffice`: an Office
   *  tab has it (now in front), so show the Office page. */
  onGiveWay?: (inOffice: boolean) => void;
  /** Whether the document is drawn (false while opening, or when it could not be). */
  onOpenChange?: (open: boolean) => void;
}

// `bytes`: the frame can take raw bytes back for open_file / recovery_load (add-on that sets it).
interface RpcMessage { yc: 'rpc'; id: unknown; cmd: string; args?: unknown; bytes?: boolean }
// The editor's document bytes: base64 text (older add-ons) or raw bytes (newer; see main's editorBinBytes).
type BinData = string | Uint8Array | ArrayBuffer;
const isBytes = (v: unknown): v is Uint8Array | ArrayBuffer => v instanceof Uint8Array || v instanceof ArrayBuffer;
// A transfer hands over the WHOLE buffer, so a partial view must be copied first.
const wholeBuffer = (v: Uint8Array | ArrayBuffer): ArrayBuffer =>
  v instanceof ArrayBuffer ? v : v.byteOffset === 0 && v.byteLength === v.buffer.byteLength ? v.buffer as ArrayBuffer : v.slice().buffer as ArrayBuffer;
// Only save_file: save_changes is the crash-recovery log, sent at the START of a save; counting
// it would let a close settle before the real save_file was sent.
const isSaveCmd = (cmd: string) => cmd === 'save_file';
/** Save As / Download as / Export to PDF: its dialog and its write. */
const isSaveAsCmd = (cmd: string) => cmd === 'save_dialog' || cmd === 'save_file_as';

export const EditorFrame = forwardRef<EditorFrameHandle, EditorFrameProps>(function EditorFrame(
  { file, hidden = false, slim = false, onCommandState, onFormat, phone = false, screen, closing = false, onClosed, onCloseFailed, onSwitchTo, onGiveWay, onOpenChange }, handleRef,
) {
  const ref = useRef<HTMLIFrameElement>(null);
  const paper = phone && file.kind === 'document';
  // 'unavailable': this host refuses Office outright (the phone's own files) — a fact, not a failure.
  const [phase, setPhase] = useState<'starting' | 'open' | 'failed' | 'unavailable'>('starting');
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  const [failure, setFailure] = useState('');
  // Why main refused to open or recover the document. It answers the sealed frame, so we keep a copy to show.
  const openErrorRef = useRef('');
  const [reportContext, setReportContext] = useState<ReportContext | null>(null);
  // Every open document has its own sealed office://<token> origin, handed out by office.open.
  // null until main has answered.
  const [opened, setOpened] = useState<{ token: string; origin: string; page?: string } | null>(null);
  const origin = opened?.origin ?? null;
  const openedRef = useRef(opened);
  openedRef.current = opened;
  // Bumped by Retry, to open the document again from the start.
  const [attempt, setAttempt] = useState(0);
  // While Save a copy runs, an overlay takes pointer and keyboard (and the frame is inert), so
  // nothing typed mid-copy is left out of it.
  const [copying, setCopying] = useState(false);
  const mountedRef = useRef(true);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; }; }, []);
  const overlayRef = useRef<HTMLDivElement>(null);
  useEffect(() => { if (copying) overlayRef.current?.focus(); }, [copying]);
  // Escape the editor itself had no use for closes the app's top layer, as a page's does.
  const dismissTop = useDismissTop();
  const dismissRef = useRef(dismissTop);
  dismissRef.current = dismissTop;
  const stateCb = useRef(onCommandState);
  stateCb.current = onCommandState;
  const formatCb = useRef(onFormat);
  formatCb.current = onFormat;
  const closedCb = useRef(onClosed);
  closedCb.current = onClosed;
  const closeFailedCb = useRef(onCloseFailed);
  closeFailedCb.current = onCloseFailed;
  const switchToCb = useRef(onSwitchTo);
  switchToCb.current = onSwitchTo;
  const giveWayCb = useRef(onGiveWay);
  giveWayCb.current = onGiveWay;
  const openChangeCb = useRef(onOpenChange);
  openChangeCb.current = onOpenChange;
  useEffect(() => { openChangeCb.current?.(phase === 'open'); }, [phase]);
  const hiddenRef = useRef(hidden);
  hiddenRef.current = hidden;
  const copyingRef = useRef(copying);
  copyingRef.current = copying;
  // A background tab is display:none, and an editor loading at zero size comes back blank: its document is let go
  // at once and opened again when the tab is shown.
  const [parked, setParked] = useState(false);
  useEffect(() => { if (parked && !hidden) setParked(false); }, [parked, hidden]);
  const originRef = useRef<string | null>(null);
  originRef.current = origin;
  // A restore replaced this file: until the editor reopens, nothing it sends reaches main — it
  // holds the OLD document, and saving it would undo the restore.
  const replacedRef = useRef(false);
  // An outside change that arrived before this document was drawn: what it is reading may predate it.
  const outsideWaitingRef = useRef(false);
  // Recovered changes are being replayed and no save has landed: they live only here and in the journal.
  const recoveringRef = useRef(false);
  // A restore landed while THIS editor held unsaved typing: it keeps the typing instead of
  // reloading. Nothing it holds may reach the file or the shared Editor.bin: save_file is answered
  // here and write_editor_bin bytes are kept here for "Save a copy…". Only the person clears it.
  const keptRef = useRef(false);
  const keptBinRef = useRef<BinData | null>(null);
  // `transfer`: buffers handed to the frame without a copy (a 100 MB document must not be cloned).
  const post = (msg: unknown, transfer?: Transferable[]) => { const o = originRef.current; if (o) { const w = ref.current?.contentWindow; if (transfer) w?.postMessage(msg, o, transfer); else w?.postMessage(msg, o); } };

  // Autosave, per document. Refs, not state: they change on every keystroke and must not re-render.
  //   dirty      changes the editor has not been asked to save yet
  //   requested  asked (yc:office-save), its save_file not here yet (save_changes and
  //              write_editor_bin arrive first)
  //   saving     a save_file is with main
  //   failed     the last save failed; only Retry, a new change or a flush tries again
  // A change while a save is out triggers exactly ONE follow-up save after its result.
  const save = useRef({
    dirty: false, requested: false, saving: false, failed: false, failMessage: '',
    // Each asked-for save gets a number; write_editor_bin records which one it answered, so
    // Save a copy can tell its own hand-over happened (else it would copy an older Editor.bin).
    requestSeq: 0, handedOverSeq: 0,
    // A wait gave up on a save still with main; if it then fails this frame is gone, so toast it.
    drainPending: false,
    timer: 0 as ReturnType<typeof setTimeout> | 0,
    requestTimer: 0 as ReturnType<typeof setTimeout> | 0,
    waiters: [] as Array<() => void>,
    // Save As: the editor sends "not modified" when ANY save starts, and again when a copy is
    // done, yet a Save As never writes the document's own file. droppedAt: when one last dropped
    // unsaved changes; saveAsDirty: unsaved when Save As began; saveAsUntil: ignore it until then.
    droppedAt: 0, saveAsDirty: false, saveAsUntil: 0,
    // The editor's last freeze (ask → bytes handed over); askedAt 0 means no ask outstanding.
    askedAt: 0, handOverMs: 0,
    // An automatic retry is under way: the strip keeps the failure (no "Saving…" flicker).
    quiet: false,
  });
  // The automatic retries of a failed save: pending timer and tries so far.
  const retry = useRef({ timer: 0 as ReturnType<typeof setTimeout> | 0, n: 0 });
  const scheduleRetry = () => {
    const r = retry.current;
    if (r.timer || keptRef.current || !mountedRef.current) return;
    if (r.n >= SAVE_RETRY_DELAYS_MS.length) {
      // Every failure path calls this right after markFailed. Only the strip's text changes:
      // failMessage stays the real reason, which Save a copy and close read.
      markFailed(file.path, savedGiveUpMessage(save.current.failMessage));
      return;
    }
    const delay = SAVE_RETRY_DELAYS_MS[r.n];
    r.timer = setTimeout(() => {
      r.timer = 0;
      r.n += 1;
      const s = save.current;
      if (!mountedRef.current || keptRef.current || !s.failed || s.saving || s.requested) return;
      s.quiet = true;
      requestSave();
    }, delay);
  };
  const retrySucceeded = () => {
    const r = retry.current;
    if (r.timer) { clearTimeout(r.timer); r.timer = 0; }
    r.n = 0;
    save.current.quiet = false;
  };
  // A save that failed without save_file failing (write_editor_bin refused, the editor gave up,
  // or no save_file came). Same outcome as a failed save_file.
  const failRequested = (message: string) => {
    const s = save.current;
    if (s.requestTimer) { clearTimeout(s.requestTimer); s.requestTimer = 0; }
    if (!s.requested || s.saving) return;
    s.requested = false;
    s.askedAt = 0;
    s.dirty = true;
    s.failed = true;
    s.failMessage = message;
    s.quiet = false;
    markFailed(file.path, message);
    scheduleRetry();
    wake();
  };
  const requestSave = () => {
    const s = save.current;
    if (s.timer) { clearTimeout(s.timer); s.timer = 0; }
    s.dirty = false;
    s.failed = false;
    // Any save that is not a quiet automatic retry starts a fresh cycle of tries.
    if (!s.quiet) retry.current.n = 0;
    s.requested = true;
    s.requestSeq += 1;
    s.askedAt = Date.now();
    armRequestLimit();
    post({ type: 'yc:office-save' });
  };
  const armRequestLimit = () => {
    const s = save.current;
    if (s.requestTimer) clearTimeout(s.requestTimer);
    s.requestTimer = setTimeout(() => { s.requestTimer = 0; failRequested("Office didn't finish saving this file."); }, isRemoteMode() ? PHONE_REQUESTED_SAVE_LIMIT_MS : REQUESTED_SAVE_LIMIT_MS);
  };
  const armAutosave = () => {
    if (keptRef.current) return;  // kept after a restore: nothing is saved to the file
    const s = save.current;
    if (s.timer) clearTimeout(s.timer);
    s.timer = setTimeout(() => { s.timer = 0; requestSave(); }, autosaveDelay(s.handOverMs));
  };
  // Every waiter re-checks after any change of save state.
  const wake = () => save.current.waiters.slice().forEach((w) => w());
  const saveSettled = () => {
    const s = save.current;
    s.saving = false;
    if (s.dirty && !s.failed) {
      // At once when someone waits: a close or Done must not settle with a change still unsaved.
      if (s.waiters.length > 0) requestSave(); else armAutosave();
    }
    wake();
  };
    /**
   * Save whatever is unsaved. Resolves ok once nothing is dirty, requested or saving, else with
   * main's message. At the cap it is ok only if a save_file is with main and nothing changed
   * since (main drains it); never while anything is dirty.
   */
  // Resolves once no asked-for hand-over is outstanding (kept after a restore), or after capMs.
  const untilNotRequested = (capMs: number) => new Promise<void>((resolve) => {
    const s = save.current;
    const done = () => { clearTimeout(cap); s.waiters = s.waiters.filter((w) => w !== check); resolve(); };
    const check = () => { if (!s.requested) done(); };
    const cap = setTimeout(done, capMs);
    s.waiters.push(check);
    check();
  });
  const flush = (capMs: number = CLOSE_SAVE_WAIT_MS): Promise<FlushResult> => {
    const s = save.current;
    // Kept after a restore: these changes can never be saved, so every flush reports failure.
    if (keptRef.current) return untilNotRequested(capMs).then(() => ({ ok: false, message: REPLACED_WHILE_EDITING }));
    const settled = () => !s.dirty && !s.requested && !s.saving && !s.timer;
    if (!originRef.current || (settled() && !s.failed)) return Promise.resolve({ ok: true });
    return new Promise<FlushResult>((resolve) => {
      const finish = (r: FlushResult) => {
        clearTimeout(cap);
        s.waiters = s.waiters.filter((w) => w !== check);
        resolve(r);
      };
      const check = () => {
        if (s.failed && !s.requested && !s.saving) finish({ ok: false, message: s.failMessage });
        else if (settled()) finish({ ok: true });
      };
      const cap = setTimeout(() => {
        if (s.saving && !s.dirty) { s.drainPending = true; finish({ ok: true }); return; }
        const message = "Office didn't finish saving this file.";
        // Recorded as a failed save, so the tab (or in-place editor) shows it with its actions.
        s.failed = true; s.failMessage = message; s.dirty = true;
        if (s.requested) { s.requested = false; if (s.requestTimer) { clearTimeout(s.requestTimer); s.requestTimer = 0; } }
        markFailed(file.path, message);
        finish({ ok: false, message });
      }, capMs);
      s.waiters.push(check);
      if ((s.dirty || s.failed) && !s.saving && !s.requested) requestSave();
    });
  };
  // A half-typed cell is no change yet, so the editor finishes it before anything judges whether there is one.
  // False when the editor refused what is typed (a mistake in a formula): leaving now would drop it.
  const finishTyping = (): Promise<boolean> => new Promise((resolve) => {
    const done = (unfinished = false) => { clearTimeout(cap); journalWaiters.current = journalWaiters.current.filter((w) => w !== done); resolve(!unfinished); };
    const cap = setTimeout(done, 1_500);
    journalWaiters.current.push(done);
    post({ type: 'yc:office-journal' });
  });
  const flushTyping = async (capMs?: number): Promise<FlushResult> => {
    if (!isRemoteMode()) {
      if (originRef.current && phaseRef.current === 'open' && file.kind === 'spreadsheet' && !(await finishTyping())) return { ok: false, message: UNFINISHED_CELL };
      return flush(capMs);
    }
    const say = () => { if (mountedRef.current && saveStateFor(file.path).note !== READ_ONLY) markNote(file.path, document.documentElement.dataset.remoteConnection === 'connected' ? 'Saving…' : 'Reconnecting. Your changes are still here.'); };
    say();
    const saying = setInterval(say, 1_000);
    try {
      if (originRef.current && phaseRef.current === 'open' && !(await finishTyping())) { clearNote(file.path); return { ok: false, message: UNFINISHED_CELL }; }
      return await flush(PHONE_SAVE_WAIT_MS);
    } finally { clearInterval(saying); }
  };
  const flushRef = useRef(flushTyping);
  flushRef.current = flushTyping;
    /** Ask the editor to save now. True only when it handed bytes over for THIS request; marking
   *  dirty makes a save already under way follow up, since its bytes may predate the newest typing. */
  const handOver = async (): Promise<boolean> => {
    const s = save.current;
    post({ type: 'yc:office-finish-typing' }); // a save alone leaves a half-typed cell open and out of the bytes
    if (keptRef.current) {
      // Kept after a restore: take the bytes and answer its save_file here; nothing reaches disk.
      s.requestSeq += 1;
      s.requested = true;
      post({ type: 'yc:office-save' });
      await untilNotRequested(CLOSE_SAVE_WAIT_MS);
      s.requested = false;
      return keptBinRef.current !== null && s.handedOverSeq === s.requestSeq;
    }
    const before = s.requestSeq;
    s.dirty = true;
    await flush();
    return s.requestSeq > before && s.handedOverSeq === s.requestSeq;
  };
  // The person let go of kept typing. replacedRef too: the editor still holds the OLD document
  // until it goes away, so clearing keptRef alone would let an autosave hit the restored file.
  const letGoOfKept = (token: string | undefined) => {
    keptRef.current = false;
    keptBinRef.current = null;
    replacedRef.current = true;
    // Logged, never shown: main tidies the set-aside pictures later.
    if (token) void officeBridge()?.saveCopy(token, 'release').catch((cause: unknown) => reportFailure({ what: 'release the kept pictures', cause, where: 'EditorFrame.letGoOfKept', show: 'log-only' }));
  };
  const discardPending = () => {
    const s = save.current;
    if (s.timer) { clearTimeout(s.timer); s.timer = 0; }
    if (s.requestTimer) { clearTimeout(s.requestTimer); s.requestTimer = 0; }
    s.dirty = false; s.failed = false; s.requested = false; s.drainPending = false;
    wake();
  };
  // The person chose to lose the changes, so the recovery journal goes too — else the next open
  // would offer them back.
  const discard = async (): Promise<void> => {
    const token = openedRef.current?.token;
    if (keptRef.current) letGoOfKept(token);
    discardPending();
    markUnchanged(file.path);
    // Logged, never shown: the worst case is the next open offering the discarded typing again.
    if (token) await officeBridge()?.invoke(token, 'recovery_discard', {}).catch((cause: unknown) => reportFailure({ what: 'clear the recovery copy', cause, where: 'EditorFrame.discard', show: 'log-only' }));
  };
  // The window is closing: send the newest edits to the recovery journal, and start the normal
  // save too — autosave may not have fired, leaving the FILE behind. "Done" waits (capped) until
  // save_file has gone to main, ahead of journal-done on the same pipe; main's close drain
  // finishes it. A failed save is not retried: the journal keeps its edits.
  const journalWaiters = useRef<Array<(unfinished?: boolean) => void>>([]);
  const journal = (): Promise<void> => {
    if (!originRef.current || phaseRef.current !== 'open' || replacedRef.current || keptRef.current) return Promise.resolve();
    const s = save.current;
    if (s.dirty && !s.failed && !s.saving && !s.requested) { post({ type: 'yc:office-finish-typing' }); requestSave(); }
    const journaled = new Promise<void>((resolve) => {
      const done = () => { clearTimeout(t); journalWaiters.current = journalWaiters.current.filter((w) => w !== done); resolve(); };
      const t = setTimeout(done, 1_000);
      journalWaiters.current.push(done);
      post({ type: 'yc:office-journal' });
    });
    // Inside main's journal cap, so "done" still arrives before main gives up.
    const until = Date.now() + JOURNAL_SAVE_HANDOFF_MS;
    return Promise.all([journaled.then(() => {
      // Journaling finished a half-typed cell, which only now is a change to save.
      if (s.dirty && !s.failed && !s.saving && !s.requested) requestSave();
      return untilNotRequested(Math.max(0, until - Date.now()));
    }), untilNotRequested(JOURNAL_SAVE_HANDOFF_MS)]).then(() => {});
  };
  const journalRef = useRef(journal);
  journalRef.current = journal;
  const discardRef = useRef(discard);
  discardRef.current = discard;

  // Open the document in main, and close it when this frame goes away so temp files do not
  // outlive the tab. A late answer is closed too: main counts opens, so it ends only our share.
  useEffect(() => {
    const b = officeBridge();
    let gone = false;
    let token: string | null = null;
    const mine: TokenHolder = { path: file.path, ...(slim ? { panel: { flush: () => flushRef.current() } } : {}) };
    let takingFrom: TokenHolder | null = null; // a panel editor still saving before this frame takes over
    const failWith = (message: string) => { if (!gone) { setFailure(message); setPhase('failed'); } };
    if (parked) return;
    openErrorRef.current = '';
    outsideWaitingRef.current = false;
    recoveringRef.current = false;
    if (!b) { failWith(COULD_NOT_OPEN); return; }
    b.open(file.path).then((r) => {
      if (!r.ok) { failWith(r.message); return; }
      if (gone) { void b.close(r.token).catch(() => {}); return; }
      // Another editor may already show this file under another spelling (see claimOfficeToken):
      // two editors would overwrite each other.
      const load = () => {
        replacedRef.current = false;
        // Edits kept from last time for a file that changed since: offered on the strip.
        noteRecoverOffer(file.path, r.recoverOffer === true);
        if (r.readOnly) markNote(file.path, READ_ONLY, { stay: true });
        else if (saveStateFor(file.path).note === READ_ONLY) clearNote(file.path); // made writable since
        setOpened({ token: r.token, origin: r.origin, page: r.page });
      };
      // Give back this share. An Office tab keeps the file: bring it forward.
      const giveWay = (keep: string | null) => {
        if (token) { releaseOfficeToken(token, mine); token = null; }
        void b.close(r.token).catch(() => {}); // benign: a share main still holds is dropped with the window.
        mergeDuplicateTab(file.path, keep);
        giveWayCb.current?.(keep !== null);
      };
      const other = claimOfficeToken(r.token, mine);
      if (other && !other.panel) { giveWay(other.path); return; }
      token = r.token;
      if (!other?.panel) { load(); return; }
      // A file panel's editor has it: save its typing, end it, then load here.
      takingFrom = other;
      void other.panel.flush().then((saved) => {
        if (gone) return;
        takingFrom = null;
        if (saved.ok) { endInline(other.path); load(); return; }
        // It cannot save: it stays, shown with its reason and actions.
        returnOfficeToken(r.token, other);
        giveWay(null);
        revealInline(other.path);
      });
    }, (e: unknown) => {
      // A phone's own files have no Office: a known fact, so a plain notice with no Retry
      // rather than "couldn't open", which would blame the file.
      if (!/^remote-unsupported:/.test(String((e as Error)?.message ?? ''))) { failWith(COULD_NOT_OPEN); return; }
      if (!gone) { setFailure(plainMessage(e)); setPhase('unavailable'); }
    });
    return () => {
      gone = true;
      const s = save.current;
      if (s.timer) { clearTimeout(s.timer); s.timer = 0; }
      if (s.requestTimer) { clearTimeout(s.requestTimer); s.requestTimer = 0; }
      if (retry.current.timer) { clearTimeout(retry.current.timer); retry.current.timer = 0; }
      mine.gone = true;
      if (token) {
        // Closed mid-takeover: the panel editor still has the document, so it stays registered.
        if (takingFrom && !takingFrom.gone) returnOfficeToken(token, takingFrom); else releaseOfficeToken(token, mine);
        void b.close(token).catch(() => {});
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- slim is fixed per frame
  }, [file.path, attempt, parked]);

  // Registered so Done and the header Office icon can wait for the last save, and so the quit
  // prompt's Discard reaches it.
  useEffect(() => registerFlush(file.path, (capMs) => flushRef.current(capMs), {
    discard: () => discardRef.current(), journal: () => journalRef.current(),
  }), [file.path]);

  // Open the document again from the start. Anything the old editor still sends is let go on purpose.
  const reopen = () => {
    replacedRef.current = true;
    discardPending();
    markUnchanged(file.path);
    setPhase('starting');
    setOpened(null);
    if (hiddenRef.current) setParked(true); else setAttempt((n) => n + 1);
  };

  // Another program or the assistant wrote the file: only an untouched document follows it. With unsaved typing
  // nothing changes, since the next save keeps their version in Versions and then writes ours (Destin's Q-6).
  const busyWithChanges = () => { const s = save.current; return !!(s.dirty || s.requested || s.saving || s.timer || s.failed || s.saveAsDirty || s.saveAsUntil > Date.now() || copyingRef.current || recoveringRef.current); };
  const followOutsideChange = (token: string, renewed = false) => {
    if (keptRef.current || replacedRef.current) return;
    if (phaseRef.current !== 'open') { outsideWaitingRef.current = true; return; }
    // A Save As or a copy under way needs this editor too, and typing held through a Save As is only in it,
    // however long the dialog stays open.
    if (busyWithChanges()) return;
    // Nothing here is unsaved, so its journal must not come back as "unsaved changes" over the new file.
    void officeBridge()?.invoke(token, 'recovery_discard', {}).catch((cause: unknown) => reportFailure({ what: 'clear the recovery copy', cause, where: 'EditorFrame.outsideChange', show: 'log-only' }));
    reopen();
    // After reopen, which resets the strip: the words on screen changed, so say so.
    if (!renewed) markNote(file.path, UPDATED_OUTSIDE, { stay: true });
  };
  useEffect(() => {
    if (phase !== 'open' || !opened || !outsideWaitingRef.current) return;
    outsideWaitingRef.current = false;
    followOutsideChange(opened.token);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- followOutsideChange reads refs only
  }, [phase, opened]);

  // Restore: main replaced the file, so reopen on it. Nothing unsaved is lost: the Versions window flushed before
  // asking and stays over the editor until the restore answers.
  useEffect(() => {
    const token = opened?.token;
    if (!token) return;
    return onDocumentReplaced(token, (outside, renewed) => {
      if (outside) {
        if ((!isRemoteMode() && file.kind !== 'spreadsheet') || phaseRef.current !== 'open' || busyWithChanges()) { followOutsideChange(token, renewed); return; }
        void finishTyping().then((finished) => { if (finished && mountedRef.current && openedRef.current?.token === token) followOutsideChange(token, renewed); });
        return;
      }
      const s = save.current;
      if (keptRef.current) return;
      const unsaved = !!(s.dirty || s.requested || s.saving || s.timer);
      // If something is unsaved anyway, this editor holds the only copy: keep it, never reload
      // over it, and show the save-failed actions. Main refuses its saves until it reloads.
      if (unsaved) {
        if (s.timer) { clearTimeout(s.timer); s.timer = 0; }
        if (s.requestTimer) { clearTimeout(s.requestTimer); s.requestTimer = 0; }
        keptRef.current = true;
        // A save still with main is refused and ignored here, so it must not leave "Saving…" up.
        s.dirty = true; s.failed = true; s.requested = false; s.saving = false; s.failMessage = REPLACED_WHILE_EDITING;
        markFailed(file.path, REPLACED_WHILE_EDITING, { keptAfterRestore: true });
        wake();
        return;
      }
      reopen();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- reopen and followOutsideChange read refs only
  }, [opened?.token, file.path]);

  // Comments go through this editor while it is open: a write to the file would be erased by its
  // next autosave. "Not ready" while opening or after a restore — main retries or writes the file.
  useEffect(() => {
    const token = opened?.token;
    if (!token) return;
    return onCommentsRequest(token, (id, op) => {
      if (phaseRef.current !== 'open' || replacedRef.current || keptRef.current) {
        officeBridge()?.commentsAnswer?.(id, { ok: false, error: 'editor-not-ready' }, token);
        return;
      }
      post({ type: 'yc:office-comments', id, op });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- post reads refs only
  }, [opened?.token]);

  // The closed tab saves first, then lets go.
  useEffect(() => {
    if (!closing) return;
    let cancelled = false;
    // A save that failed keeps the tab: closing must never silently throw changes away.
    void flushRef.current().then((r) => {
      if (cancelled) return;
      if (r.ok) closedCb.current?.(); else closeFailedCb.current?.(r.message);
    });
    return () => { cancelled = true; };
  }, [closing]);

  // Photo-only (`shoot`'s *-comments screens): open the comments panel and delay the mark.
  const wantsPanel = !!screen && screen.endsWith('-comments');
  const [panelShown, setPanelShown] = useState(false);
  useEffect(() => {
    if (!wantsPanel || phase !== 'open') return;
    post({ type: 'yc:office-cmd', cmd: 'comments' });
    const t = setTimeout(() => setPanelShown(true), 1500);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- post reads refs only
  }, [wantsPanel, phase]);

  // The shown document takes focus on a tab switch so keyboard and screen reader follow.
  useEffect(() => { if (!hidden && phase === 'open') ref.current?.focus(); }, [hidden, phase]);

  useImperativeHandle(handleRef, () => ({
    command: (cmd) => post(phone ? { type: 'yc:phone-format', op: 'press', value: cmd } : { type: 'yc:office-cmd', cmd }),
    format: (op, value) => post({ type: 'yc:phone-format', op, value }),
    focus: () => { ref.current?.focus(); post({ type: 'yc:phone-format', op: 'focus' }); },
    // No Retry while kept after a restore: a save would undo the restore.
    save: () => { const s = save.current; if (keptRef.current || s.saving || s.requested) return; post({ type: 'yc:office-finish-typing' }); requestSave(); },
    canSaveCopy: async () => {
      const b = officeBridge();
      const t = openedRef.current?.token;
      if (!b?.saveCopy || !t) return false;
      // Kept after a restore: the copy is made from this editor's own bytes, so it is possible.
      if (keptRef.current) return true;
      const r = await b.saveCopy(t, 'check').catch(() => null);
      return !!r && r.ok && 'possible' in r && r.possible;
    },
    saveCopy: async () => {
      const b = officeBridge();
      const t = openedRef.current?.token;
      if (!b?.saveCopy || !t) return { ok: false, message: "Office couldn't save a copy of this file." };
      // Save first: it sends the newest bytes to main even if the save itself fails again.
      setCopying(true);
      noteCopying(file.path, true);
      try {
        // Always a fresh hand-over: the copy is made from these bytes, so refuse rather than copy
        // stale ones. Said on the strip itself, which re-renders between "Saving…" and failure.
        // (Kept after a restore: the strip keeps its own message.)
        const refuse = (message: string) => { if (keptRef.current) return { ok: false as const, message }; save.current.failMessage = message; markFailed(file.path, message); return { ok: false as const, message }; };
        // The editor's own bytes when kept after a restore, handed to main for the copy only.
        const copy = (mode: 'save' | 'again') => {
          const bin = keptRef.current ? keptBinRef.current : null;
          return bin === null ? b.saveCopy(t, mode) : b.saveCopy(t, mode, bin);
        };
        const COPY_FAILED = "Office couldn't save a copy of this file.";
        if (!(await handOver())) return refuse(COPY_FAILED);
        const failCopy = (e: unknown) => ({ ok: false as const, message: plainMessage(e, COPY_FAILED) });
        let r: OfficeSaveCopyResult = await copy('save').catch(failCopy);
        // Main refused the copy (e.g. the target is open in Office): say so on the strip.
        if (!r.ok && 'message' in r) return refuse(r.message);
        // One final check: the overlay blocks typing, so bytes differ only if something slipped in
        // before it took the keyboard. If 'again' still differs, nothing is switched or discarded.
        if (r.ok && 'folder' in r) {
          const again: OfficeSaveCopyResult = (await handOver())
            ? await copy('again').catch(failCopy)
            : { ok: false, message: COPY_FAILED };
          // The first copy is complete (written then renamed), so keep it rather than delete a file
          // the person may have chosen to replace; say it is older and keep the edits here.
          if (!again.ok) return refuse(`An older copy was saved to ${r.folder}. Your newest changes are still only here.`);
        }
        if (r.ok && 'folder' in r) {
          // Save As: this tab carries on editing the COPY; the original has nothing left to save.
          discardPending();
          // The typing is safe in the copy: this slot now edits the copy, an ordinary document.
          if (keptRef.current) letGoOfKept(t);
          switchToCb.current?.(r.path, r.folder);
        }
        return r;
      } finally {
        setCopying(false);
        noteCopying(file.path, false);
      }
    },
    discard: () => discardRef.current(),
    keepForLater: async () => {
      const b = officeBridge();
      const t = openedRef.current?.token;
      if (!b || !t) return false;
      await journalRef.current(); // the newest typing into the recovery copy
      const found = await b.invoke(t, 'recovery_candidates', {}).catch((cause: unknown) => { reportFailure({ what: 'check the recovery copy', cause, where: 'EditorFrame.keepForLater', show: 'log-only' }); return null; });
      // A copy a write failed on (a full disk) is missing edits: keeping "it" would lose them.
      if (!Array.isArray(found) || found.length === 0 || (found as Array<{ partial?: boolean }>).some((c) => c.partial)) return false;
      replacedRef.current = true; // nothing more from this editor
      discardPending();
      markUnchanged(file.path);
      return true;
    },
    answerRecoverOffer: async (recover) => {
      const b = officeBridge();
      const t = openedRef.current?.token;
      noteRecoverOffer(file.path, false);
      if (!b || !t) return;
      // Logged, never shown: the offer simply comes back next open.
      if (!recover) { await b.invoke(t, 'recovery_discard_held', {}).catch((cause: unknown) => reportFailure({ what: 'clear the kept changes', cause, where: 'EditorFrame.answerRecoverOffer', show: 'log-only' })); return; }
      // Typing done since the open is not in the kept changes: save it first (it stays as a version). A failed save
      // shows its own strip, and the offer stays.
      if (!(await flushRef.current()).ok) { noteRecoverOffer(file.path, true); return; }
      // The kept edits become this document's journal; reopening the editor replays them.
      const ok = await b.invoke(t, 'recovery_accept_held', {}).catch(() => false);
      if (ok !== true) {
        noteRecoverOffer(file.path, true);
        markNote(file.path, "Office couldn't recover the unsaved changes.", { failed: true });
        return;
      }
      discardPending();
      replacedRef.current = true;
      setPhase('starting');
      setOpened(null);
      setAttempt((n) => n + 1);
    },
  }), [file.path]);

  useEffect(() => {
    if (!opened) return;
    const b = officeBridge();
    // Kept after a restore (see keptRef): answer the save's two steps here. true when handled.
    const keptRelay = (m: RpcMessage): boolean => {
      const s = save.current;
      if (m.cmd === 'save_file') {
        post({ yc: 'rpc-result', id: m.id, error: REPLACED_WHILE_EDITING });
        s.requested = false;
        wake();
        return true;
      }
      if (m.cmd === 'write_editor_bin') {
        const data = (m.args as { data?: unknown } | undefined)?.data;
        if (typeof data !== 'string' && !isBytes(data)) { post({ yc: 'rpc-result', id: m.id, error: "Office couldn't finish that." }); return true; }
        keptBinRef.current = data;
        s.handedOverSeq = s.requestSeq;
        post({ yc: 'rpc-result', id: m.id, result: 'ok' });
        wake();
        return true;
      }
      // A Save As writes the shared Editor.bin, which a kept editor never feeds.
      if (isSaveAsCmd(m.cmd)) {
        post({ yc: 'rpc-result', id: m.id, error: REPLACED_WHILE_EDITING });
        return true;
      }
      if (m.cmd === 'set_document_modified') {
        // More typing: still only in this editor. The strip stays as it is.
        if ((m.args as { modified?: unknown } | undefined)?.modified === true) s.dirty = true;
        post({ yc: 'rpc-result', id: m.id, result: null });
        return true;
      }
      return false;
    };
    // The copy holds the edits, the document's own file does not: they become unsaved again, or
    // closing now would lose them from it. The editor's own trailing "not modified" is ignored.
    const saveAsEnded = () => {
      const s = save.current;
      s.saveAsUntil = Date.now() + SAVE_AS_END_MS;

      if (!mountedRef.current || replacedRef.current || keptRef.current || openedRef.current?.token !== opened.token) { s.saveAsDirty = false; return; }
      if (!s.saveAsDirty) return;
      s.saveAsDirty = false;
      s.dirty = true;
      if (!s.failed) {
        markChanged(file.path);
        if (!s.saving && !s.requested) armAutosave();
      }
    };
    const relay = (m: RpcMessage) => {
      if (!b) return;
      // Replaced under this editor (a restore) and reopening: answer, send nothing.
      if (replacedRef.current) { post({ yc: 'rpc-result', id: m.id, error: 'This file was restored from a kept version, so Office is reloading it.' }); return; }
      if (keptRef.current && keptRelay(m)) return;
      const args = m.args && typeof m.args === 'object' ? m.args as Record<string, unknown> : {};
      // The editor says when the document changes; the host decides when to save.
      if (m.cmd === 'set_document_modified' && args.modified === true) {
        const s = save.current;
        s.dirty = true;
        // Typing again: any Save As is over, and "not modified" is the editor's own again.
        s.saveAsUntil = 0;
        // Their own typing now: the news that it was reloaded has been seen.
        if (saveStateFor(file.path).note === UPDATED_OUTSIDE) clearNote(file.path);
        // The editor re-marks "modified" after its own failed save; counting that as typing
        // would retry a read-only file every 3 s. While failed, only Retry or a flush tries.
        if (!s.failed) {
                    // An older add-on sends this twice per keystroke; do not redraw every reader twice.
          // this twice per typed character, and each mark redrew every reader of the save state.
          if (saveStateFor(file.path).phase !== 'unsaved') markChanged(file.path);
          if (!s.saving && !s.requested) armAutosave();
        }
      }
      // The add-on sends "modified" only on change, so its edit batches (about one a second
      // while typing) restart the autosave wait. Not while nothing is unsaved or a save is out.
      if (m.cmd === 'save_changes') {
        const s = save.current;
        if (s.dirty && !s.failed && !s.saving && !s.requested) armAutosave();
      }
      // The editor says "modified" then "not modified" while laying a document out, and after
      // an undo to the saved state: drop the pending save rather than rewrite an unchanged file.
      if (m.cmd === 'set_document_modified' && args.modified === false) {
        const s = save.current;
        // Not while a requested save is out: the editor says this BEFORE its save_file.
        if (s.dirty && !s.saving && !s.failed && !s.requested && Date.now() >= s.saveAsUntil) {
          s.droppedAt = Date.now();
          s.dirty = false;
          if (s.timer) { clearTimeout(s.timer); s.timer = 0; }
          markUnchanged(file.path);
        }
      }
      // A new try: the last failure's notice is out of date.
      if (m.cmd === 'save_dialog' || m.cmd === 'print_document') clearNote(file.path);
      // Unsaved when Save As began: still pending, or just dropped by its "not modified".
      if (m.cmd === 'save_dialog') {
        const s = save.current;
        s.saveAsDirty = s.dirty || Date.now() - s.droppedAt < SAVE_AS_START_MS;
        s.saveAsUntil = Date.now() + SAVE_AS_MAX_MS;
      }
      // The bytes of an asked-for save: how long the editor froze to gather them (autosaveDelay).
      if (m.cmd === 'write_editor_bin' && save.current.requested && save.current.askedAt) {
        save.current.handOverMs = Date.now() - save.current.askedAt;
        save.current.askedAt = 0;
      }
      // A large document may take minutes to leave a phone; its upload has a limit of its own.
      if (m.cmd === 'write_editor_bin' && isRemoteMode() && save.current.requestTimer) { clearTimeout(save.current.requestTimer); save.current.requestTimer = 0; }
      if (m.cmd === 'recovery_load') recoveringRef.current = true;
      const saving = isSaveCmd(m.cmd);
      // The request this hand-over answers: the one current when it arrived.
      const seq = save.current.requestSeq;
      if (saving) {
        const s = save.current;
        s.saving = true;
        s.saveAsUntil = 0;  // a real save: no Save As is holding "not modified" now
        // A pending timer would only start a second save behind this one.
        s.requested = false;
        s.askedAt = 0; // a later Save As's bytes are no measure of an autosave's freeze
        if (s.requestTimer) { clearTimeout(s.requestTimer); s.requestTimer = 0; }
        if (s.timer) { clearTimeout(s.timer); s.timer = 0; }
        // An automatic retry stays quiet: the failure shows until a save lands.
        if (!s.quiet) markSaving(file.path);
      }
      // Raw bytes for open_file/recovery_load only when the frame can take them (older add-ons get
      // base64). Older add-ons also send the whole document to recovery_begin, which needs only its type.
      let sendArgs: unknown = m.args ?? {};
      const wantsBytes = m.bytes === true && (m.cmd === 'open_file' || m.cmd === 'recovery_load');
      if (wantsBytes) sendArgs = { ...args, bytes: true };
      else if (m.cmd === 'recovery_begin' && 'data' in args) { const { data: _drop, ...rest } = args; sendArgs = rest; }
      const send = () => b.invoke(opened.token, m.cmd, sendArgs);
      const sent = isRemoteMode()
        ? sendOverPhone(send, m.cmd, () => { if (mountedRef.current) markNote(file.path, 'Reconnecting. Your changes are still here.'); })
        : send();
      sent.then((result) => {
        // save_file_as and print answers name a folder, and the sealed frame is never told folders.
        const answer = m.cmd === 'save_file_as' || m.cmd === 'print_document' ? 'ok' : result;
        // Bytes from main (only ever asked for above) go to the frame by transfer, not by copy.
        const inner = isBytes(answer) ? answer : isBytes((answer as { data?: unknown } | null)?.data) ? (answer as { data: Uint8Array | ArrayBuffer }).data : null;
        if (wantsBytes && inner) {
          const buf = wholeBuffer(inner);
          const out = isBytes(answer) ? buf : { ...(answer as object), data: buf };
          post({ yc: 'rpc-result', id: m.id, result: out }, [buf]);
        } else post({ yc: 'rpc-result', id: m.id, result: answer });
        if (m.cmd === 'open_file' || m.cmd === 'recovery_load') openErrorRef.current = '';
        // The Save As is over when its copy is written, or when its dialog was cancelled.
        if (m.cmd === 'save_file_as' || (m.cmd === 'save_dialog' && result === null)) saveAsEnded();
        // The editor marks the document modified too, so autosave writes the recovered changes.
        if (m.cmd === 'recovery_load' && mountedRef.current) {
          markNote(file.path, (result as { outsideChange?: unknown } | null)?.outsideChange === true ? (slim ? RECOVERED_OVER_CHANGE_SLIM : RECOVERED_OVER_CHANGE) : RECOVERED);
        }
        if (m.cmd === 'save_file_as' && mountedRef.current) {
          const r = result as { name?: unknown; folder?: unknown; file?: OfficeFile } | null;
          // A copy Office can edit opens in a new tab beside this one. A file panel's editor (slim)
          // has no tab strip, so it keeps the note.
          if (r?.file && typeof r.file.path === 'string' && !slim) openCopyBeside(r.file, file.path);
          else if (r && typeof r.name === 'string' && typeof r.folder === 'string') markNote(file.path, `Saved a copy as ${r.name} in ${r.folder}.`);
        }
        // Printing couldn't be shown and the person saved a PDF instead.
        if (m.cmd === 'print_document' && mountedRef.current) {
          const saved = (result as { saved?: { name?: unknown; folder?: unknown } } | null)?.saved;
          if (saved && typeof saved.name === 'string' && typeof saved.folder === 'string') markNote(file.path, `Saved a copy as ${saved.name} in ${saved.folder}.`);
        }
        // A late answer after unmount must not write save state for a file no editor holds.
        if (!mountedRef.current) return;
        // Nor one for a document this editor let go of (restored, or reopened on a new token).
        if (replacedRef.current || keptRef.current || openedRef.current?.token !== opened.token) return;
        if (m.cmd === 'write_editor_bin') { save.current.handedOverSeq = seq; if (isRemoteMode() && save.current.requested) armRequestLimit(); }
        if (saving) {
          recoveringRef.current = false;
          save.current.drainPending = false;
          // The time caps may already have called this save failed; it landed, so clear that.
          save.current.failed = false;
          // A change during the save keeps "Saving…" for the follow-up save.
          if (save.current.dirty) markChanged(file.path); else markSaved(file.path);
          retrySucceeded();
          saveSettled();
        }
      }, (e: unknown) => {
        const message = plainMessage(e, saving || m.cmd === 'save_file_as' ? "Office couldn't save this file." : m.cmd === 'print_document' ? "Office couldn't print this document." : "Office couldn't finish that.");
        post({ yc: 'rpc-result', id: m.id, error: message });
        if (m.cmd === 'recovery_load') recoveringRef.current = false; // nothing was replayed
        // 'refused' and "couldn't finish that" name no reason (a recovery with nothing to load).
        if ((m.cmd === 'open_file' || m.cmd === 'recovery_load') && message !== 'refused' && message !== "Office couldn't finish that.") openErrorRef.current = message;
        // bridge.js does not show a Save As failure, so main's reason goes on our strip.
        // A bare 'refused' is no sentence for a person.
        if (isSaveAsCmd(m.cmd)) saveAsEnded();
        if (isSaveAsCmd(m.cmd) && mountedRef.current) markNote(file.path, message === 'refused' ? "Office couldn't save this file." : message, { failed: true });
        // bridge.js only logs a Print failure, so the reason goes on the strip.
        if (m.cmd === 'print_document' && mountedRef.current) markNote(file.path, message === 'refused' ? "Office couldn't print this document." : message, { failed: true });
        if (!mountedRef.current) {
          // A save the close let go of that then failed: the tab is gone, so toast it.
          if (saving && save.current.drainPending) noteCloseFailedWhileHidden(file.path);
          return;
        }
        // No stale "couldn't save" for a document let go of, or over the kept-after-restore message.
        if (replacedRef.current || keptRef.current || openedRef.current?.token !== opened.token) return;
        // A refused step of an asked-for save ends it without a save_file.
        if (!saving && (m.cmd === 'write_editor_bin' || m.cmd === 'get_current_path')) {
          failRequested(m.cmd === 'write_editor_bin' ? message : "Office couldn't save this file.");
        }
        if (saving) {
          // Main's message is already written for a person, so the strip shows it as is.
          markFailed(file.path, message);
          save.current.dirty = true;
          save.current.failed = true;
          save.current.failMessage = message;
          save.current.quiet = false;
          // A temporary cause (busy file, drive back) then clears by itself.
          scheduleRetry();
          saveSettled();
        }
      });
    };
    const onMessage = (e: MessageEvent) => {
      if (e.origin !== opened.origin || e.source !== ref.current?.contentWindow) return;
      const d = e.data as { yc?: string; type?: string; unfinished?: boolean; state?: OfficeCommandState } | null;
      if (d?.yc === 'ready') {
        post({ type: OFFICE_THEME_MESSAGE, theme: editorTheme(opened.origin, paper) });
        post({ type: OFFICE_MODE_MESSAGE, slim });
        // An add-on that can take raw bytes waits for this; older ones ignore it.
        post({ yc: 'event', name: 'host-features', payload: { binBytes: !isRemoteMode() } });
        // The name, never the path: bridge.js needs only name and extension, and the sealed frame
        // must not learn where the file lives.
        post({ yc: 'event', name: 'open-file', payload: file.name });
      }
      if (d?.yc === 'rpc' && typeof (d as RpcMessage).cmd === 'string') relay(d as RpcMessage);
      // The bridge says when the document is really drawn — "opened" only means accepted.
      if (d?.type === 'yc:office-loaded') setPhase('open');
      // The converter failed: the editor's error box sits in the still-hidden frame, so show ours.
      if (d?.type === 'yc:office-failed' && phaseRef.current === 'starting') {
        setFailure(openErrorRef.current || COULD_NOT_OPEN);
        setPhase('failed');
      }
      if (d?.type === 'yc:office-state' && d.state) stateCb.current?.(d.state);
      if (d?.type === 'yc:phone-state') formatCb.current?.((d as { format?: OfficeFormat }).format ?? {});
      if (d?.type === 'yc:office-esc') dismissRef.current();
      // Save pressed with nothing the editor thinks is waiting: save what this side still holds,
      // else say so — a press is never met with silence.
      if (d?.type === 'yc:office-save-pressed' && !keptRef.current) {
        const s = save.current;
        clearNote(file.path);
        if (s.saving || s.requested) { /* under way */ }
        else if (s.dirty || s.failed || s.saveAsDirty) requestSave();
        else markNote(file.path, 'All changes saved.');
      }
      if (d?.type === 'yc:office-journaled') journalWaiters.current.slice().forEach((w) => w(d.unfinished === true));
      // Answers to main's comment requests, and news that a comment changed.
      const c = d as { id?: unknown; result?: unknown } | null;
      if (d?.type === 'yc:office-comments-result' && typeof c?.id === 'string') b?.commentsAnswer?.(c.id, c.result, opened.token);
      if (d?.type === 'yc:office-comments-changed') b?.commentsChanged?.(opened.token);
    };
    window.addEventListener('message', onMessage);
    const stopTheme = watchOfficeTheme(() => post({ type: OFFICE_THEME_MESSAGE, theme: editorTheme(opened.origin, paper) }));
    return () => { window.removeEventListener('message', onMessage); stopTheme(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- post/save read refs; slim is fixed per frame
  }, [file.path, opened]);

  const editorIframe = (
    <iframe
      ref={ref}
      src={origin === null ? undefined : opened?.page ? `${opened.page}${phone ? '&phone=1' : ''}` : `${origin}/index.html`}
      title={file.name}
      // Scripts, workers and storage on ITS origin, never the app's.
      sandbox="allow-scripts allow-same-origin allow-forms allow-downloads allow-modals"
      // select-none: a select-all on the app page would tint the whole editor box blue.
      className={`absolute border-0 select-none ${slim ? '' : 'inset-0 w-full h-full'} ${phase === 'open' ? '' : 'invisible'}`}
      style={slim ? (paper ? PAPER_OVERSCAN : !phone ? SLIM_OVERSCAN : file.kind === 'spreadsheet' ? SHEET_OVERSCAN : SLIDE_OVERSCAN) : undefined}
      // Inert while a copy is written: the overlay alone left the frame reachable by Tab.
      inert={copying}
    />
  );

  return (
    // clip, not hidden: focusing the typing box scrolls a hidden-overflow frame and cuts off the editor's top.
    <div className="absolute inset-0 overflow-clip" hidden={hidden}>
      {phase === 'open' && !hidden && screen && (!wantsPanel || panelShown) && <ScreenMark name={screen} />}
      {slim ? editorIframe : (
        // The Office page draws the editor as one rounded card. The border only once the document
        // shows: an empty outline around "Opening…" or an error reads as a broken editor.
        <div className={`absolute inset-x-2 top-0 bottom-2 rounded-lg overflow-hidden ${phase === 'open' ? 'border border-edge' : ''}`}>{editorIframe}</div>
      )}
      {copying && (
        <div ref={overlayRef} tabIndex={-1} className="absolute inset-0 bg-panel/70 flex items-center justify-center outline-none" aria-busy="true">
          <LoadingState what="a copy" verb="Saving" />
        </div>
      )}
      {phase === 'starting' && <div className="absolute inset-0"><LoadingState what={stripExt(file.name)} verb="Opening" /></div>}
      {phase === 'failed' && (
        <div className="p-6 max-w-xl mx-auto">
          <ErrorState
            variant="inline"
            message={failure}
            onRetry={() => { setPhase('starting'); setOpened(null); setAttempt((n) => n + 1); }}
            onReportBug={failure === COULD_NOT_OPEN ? () => setReportContext({ surface: 'Office', error: failure }) : undefined}
            onDiagnose={failure === COULD_NOT_OPEN ? () => setReportContext({ surface: 'Office', error: failure, diagnose: true }) : undefined}
          />
          {reportContext && <BugReportPopup open={!hidden} onClose={() => setReportContext(null)} context={reportContext} />}
        </div>
      )}
      {phase === 'unavailable' && <div className="p-6 max-w-xl mx-auto"><EmptyState message={failure} /></div>}
    </div>
  );
});
