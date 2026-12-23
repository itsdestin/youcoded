// Earlier versions of a file the YouCoded assistant changed, as the file view shows them.
export interface FileVersion {
  id: string;
  /** When this content was replaced (ISO). */
  at: string;
  /** 'assistant': kept just before a Write or Edit. 'before-restore': the content a Restore replaced.
   *  'deleted': the file as it was before a command that names it for deletion. */
  reason: 'assistant' | 'before-restore' | 'deleted';
  bytes: number;
  /** Over the per-file cap: the change is listed, but there is no copy to restore. */
  tooLarge?: boolean;
  /** The chat that changed it, when it still has a name. */
  chatName?: string;
}

export type FileVersionList =
  /** `missing`: the file has been moved or deleted. `excluded`: a password or key file, never copied. */
  | { ok: true; versions: FileVersion[]; missing: boolean; excluded: boolean }
  | { ok: false; error: string };

export type FileRestoreResult =
  | { ok: true }
  | { ok: false; message: string }
  /** A settings or .env file: ask first, then send `confirmed`. */
  | { ok: false; needsConfirm: true; path: string };
