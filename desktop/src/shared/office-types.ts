// Office shared shapes. Office is the Euro-Office editors (an AGPL add-on) in a built-in page. Each open document gets its
// own sealed origin, office://<token>; editor requests reach main only via window.claude.office.invoke, where main
// re-checks the command and that the asking window opened the document.

export type OfficeKind = 'document' | 'spreadsheet' | 'presentation';

/** A file Office can open, as the start screen lists it. */
export interface OfficeFile {
  /** Absolute path — the identity of a tab and of its versions. */
  path: string;
  name: string;
  kind: OfficeKind;
  /** The folder it lives in, shown as the row's second line. */
  folder: string;
  /** ISO time it was last opened in Office (Recent) or changed (project files). */
  at: string;
}

/** One kept copy of a file. Autosave writes the real file, so versions are how a change is taken back. */
export interface OfficeVersion {
  id: string;
  at: string;
  /** Why it was kept: when you opened the file, a periodic autosave point,
   *  the copy the assistant was about to replace,
   *  or the copy made just before a restore replaced the file. */
  reason: 'opened' | 'autosave' | 'before-restore' | 'assistant' | 'other-device';
  bytes: number;
}

/** The token and sealed origin of an opened document; frame `${origin}/index.html`. `recoverOffer`: edits kept from last
 *  time for a file that changed since. */
export type OfficeOpen = { ok: true; token: string; origin: string; recoverOffer?: true; readOnly?: true;
  /** A paired phone: the computer's port that serves this document's editor. remote-office.ts turns it into `origin` and `page`. */
  phone?: { port: number; base: string; key: string }; page?: string } | { ok: false; message: string };

export interface OfficeStatus {
  /** False when this build carries no Office add-on (e.g. a platform without a bundle yet). */
  available: boolean;
  /** A paired phone: where it can fetch the editor ahead of time (remote-office.ts makes the address). */
  phone?: { port: number; base: string } | null;
  editorOrigin?: string;
  recent: OfficeFile[];
  /** Office files in the project of the focused conversation. partial: the list is not all of them — still being
   *  read (ask again), or cut because the project is too large. */
  project: { name: string; files: OfficeFile[]; partial?: 'reading' | 'capped' } | null;
}

export interface OfficeBridge {
  /** projectRoot: the focused conversation's project folder, or null for none. */
  status(projectRoot: string | null): Promise<OfficeStatus>;
  /** A new blank file in the given project (or Documents), opened at once. */
  create(kind: OfficeKind, projectRoot: string | null): Promise<{ ok: true; file: OfficeFile } | { ok: false; message: string }>;
  /** The system's file picker, Office files only. null when cancelled. */
  pick(): Promise<OfficeFile | null>;
  /** Office Home's row actions. NOT BUILT in main: only the workbench fakes them. Rename keeps the passed extension. */
  rename?(path: string, newName: string): Promise<{ ok: true; file: OfficeFile } | { ok: false; message: string }>;
  /** "Make a copy": "<name> (copy).<ext>" beside the file, never over an existing one. */
  duplicate?(path: string): Promise<{ ok: true; file: OfficeFile } | { ok: false; message: string }>;
  /** Remove a file from Recent; the file itself is untouched. */
  forgetRecent?(path: string): Promise<void>;
  /** Start editing a file. Opening a file this window already has open returns the same token. */
  open(path: string): Promise<OfficeOpen>;
  /** One editor request (its bridge's command name and arguments), relayed for the frame. */
  invoke(token: string, cmd: string, args: unknown): Promise<unknown>;
  /** Stop editing; the document's temporary files are removed. */
  close(token: string): Promise<void>;
  versions(path: string): Promise<OfficeVersion[]>;
  /** Replace the file with a kept copy; the current file is kept first. */
  restore(path: string, versionId: string): Promise<{ ok: true } | { ok: false; message: string }>;
  /** A document this window has open was replaced. A restore: the editor holding `token` must reopen the file, and
   *  main refuses its saves until it does. `outside`: another program or the assistant wrote it; reload only an
   *  untouched document. Optional: only hosts with Office send it. */
  /** `renewed`: a phone's editor went on after its session ended and must open afresh; the words are the same.
   *  `copiedAs`: the file had changed meanwhile, so that editor's version went beside it under this name. */
  onChanged?(cb: (p: { path: string; token: string; outside?: boolean; renewed?: boolean; copiedAs?: string }) => void): () => void;
  /** "Save a copy…" after a failed save: `check` (can it succeed), `save` (asks where, never touches the original), `again`
   *  (rewrite that copy if the bytes changed), 'release' (the editor kept after a restore was let go). */
  saveCopy(token: string, mode: 'check' | 'save' | 'again' | 'release', editorBin?: string | Uint8Array | ArrayBuffer): Promise<OfficeSaveCopyResult>;
  /** Before this window closes, main asks its editors to send their newest edits to the recovery
   *  journal, and waits (≤1.5 s) for journalDone with the same id. Desktop only. */
  onJournalRequest?(cb: (id: string) => void): () => void;
  journalDone?(id: string): void;
  /** A quit, or the last window's close, was refused because this window has unsaved files
   *  (main/unsaved-quit.ts): show their list. Desktop only. */
  onUnsavedPrompt?(cb: (p: OfficeUnsavedPrompt) => void): () => void;
  /** "Discard and quit/close" on that list: main goes ahead with what it held. */
  proceedClose?(): void;
  /** The list was dismissed: main forgets what it held. */
  dismissPrompt?(): void;
  /** Names (never folders) of this window's unsaved files: the quit gate refuses while any window has one. Desktop only. */
  setOtherUnsaved?(names: string[]): void;
  /** Comments go through the document's editor (main/office/office-comments.ts): main asks, the window answers, and reports
   *  comments changed in the editor. Desktop only. */
  onCommentsRequest?(cb: (req: { token: string; id: string; op: unknown }) => void): () => void;
  commentsAnswer?(id: string, result: unknown, token: string): void;
  commentsChanged?(token: string): void;
}

/** main → renderer: a quit (mode 'quit') or the last window's close was refused for unsaved files. */
export interface OfficeUnsavedPrompt {
  mode: 'quit' | 'close';
  /** Teardown already ran (the chats have stopped); restartDropped: a restart became a quit. */
  afterTeardown: boolean;
  restartDropped: boolean;
}

export type OfficeSaveCopyResult =
  | { ok: true; possible: boolean }
  /** Saved: `path` is where the copy went (the tab switches to it); `folder` is its folder's
   *  name, the only part of the path ever shown. */
  | { ok: true; folder: string; path: string }
  /** 'again': whether the editor's newest bytes matched what is already in the copy (then
   *  nothing was written); otherwise the copy was written again with them. */
  | { ok: true; folder: string; path: string; unchanged: boolean }
  | { ok: true; released: true }
  | { ok: false; cancelled: true }
  | { ok: false; message: string };

/** Largest file Office opens: x2t translates it whole and the editor holds it in memory. */
export const OFFICE_MAX_BYTES = 200 * 1024 * 1024;

/** Largest translated document a save may hand back. It runs about 5× the file; the cap stops a runaway frame from
 *  exhausting main. */
export const EDITOR_BIN_MAX_BYTES = 1024 * 1024 * 1024;
