// Document comments: shared types ("Web Annotation-flavored" record shape). Main, the renderer and the
// dependency-free Claude Code MCP script (which hand-copies these shapes) must agree on it byte-for-byte.
export type CommentAuthor = 'user' | 'assistant' | `person:${string}`;

export interface TextQuoteSelector {
  type: 'TextQuoteSelector'; // W3C Web Annotation Data Model §4.2.3
  exact: string; // the quoted text itself
  prefix: string; // ~32 chars before, whitespace-collapsed
  suffix: string; // ~32 chars after, whitespace-collapsed
  /** 0-indexed: which match of `exact` this was at creation, without offsets a later edit would invalidate. */
  occurrence: number;
}

export interface CellSelector {
  type: 'CellSelector';
  cell: string; // "C4"
  sheet?: string; // sheet tab name; absent = the workbook's only sheet
}

export type CommentSelector =
  | { kind: 'text'; selector: TextQuoteSelector; lineHint?: [number, number] }
  | { kind: 'cell'; selector: CellSelector };

export interface CommentReply {
  id: string; // `${commentId}-r${n}`, account-ready (§1.2)
  author: CommentAuthor;
  text: string;
  createdAt: number;
}

export interface ResolveEvent {
  by: CommentAuthor;
  at: number;
  action: 'resolved' | 'reopened';
}

export interface PersistedComment {
  id: string;
  /** Project-relative (or absolute, for the fallback store). */
  path: string;
  selector: CommentSelector;
  text: string;
  author: CommentAuthor;
  createdAt: number;
  replies: CommentReply[];
  resolved: boolean;
  /** Full resolve/reopen audit trail, so the assistant's decisions stay legible afterwards. */
  history: ResolveEvent[];
  /** Set by the anchoring pass at READ time, never persisted, so writers racing on `resolved`/`text` never also
   *  race on a derived field. */
  status?: 'anchored' | 'detached';
}

/** The on-disk sidecar, `.youcoded/comments/<relative/path/to/file>.json`. `version` allows migrate-on-read. */
export interface CommentsSidecarFile {
  version: 1;
  comments: PersistedComment[];
}

// The docx/xlsx pending-mutation queue. The Claude Code MCP script cannot read those formats, so for any operation
// (even a read) it writes `.youcoded/comments/.pending/<id>.json` and polls for `<id>.result.json`, written by
// pending-mutation-queue.ts. The script hand-copies this shape; keep them identical.
type PendingMutationKind = 'list' | 'add' | 'reply' | 'resolve' | 'reopen' | 'move';

export interface PendingMutationRequest {
  /** Also the basename of the request and result files; a fresh `randomUUID()` each time, so the write needs no
   *  lock, only an atomic tmp-then-rename. */
  id: string;
  kind: PendingMutationKind;
  format: 'docx' | 'xlsx';
  /** Project-relative (or fallback-absolute) path as in `PersistedComment.path`, never the resolved absolute path,
   *  so the applier's containment check (`resolveTarget`) sees the usual input. */
  path: string;
  /** The MCP script's spawn-time project root. **Advisory only: the applier NEVER authorizes with it** (anything
   *  able to write the folder could set it); it resolves against the watcher's own verified root. */
  projectRoot: string;
  /** This session's secret (`YOUCODED_MCP_TOKEN`), on EVERY request. The applier refuses (`invalid-request-token`,
   *  constant-time compare) a token not belonging to a Claude Code session sharing this queue: this is the
   *  authorization boundary. */
  token: string;
  /** `reply`/`resolve`/`reopen`/`move` only. */
  commentId?: string;
  /** `add`/`reply` only. */
  text?: string;
  /** `add`/`reply` only. */
  author?: CommentAuthor;
  /** `add` only. */
  selector?: CommentSelector;
  /** `move` only. */
  newSelector?: CommentSelector;
  createdAt: number;
}

/** `list` returns `comments`; `add` returns `id`; `move` returns `id` only for an xlsx target whose cell-embedded id
 *  changed; the rest return `{ok:true}`. */
export type PendingMutationResult =
  // `reply` is the persisted CommentReply when the docx/xlsx writer returns it (optional, today they return
  // `{ok:true}`). `queued`: the file is open in Office and its editor could not take the change yet; kept until it can.
  | { ok: true; comments?: PersistedComment[]; id?: string; reply?: CommentReply; queued?: true }
  | { ok: false; error: string; features?: string[] };
