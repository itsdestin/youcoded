// The ask and answer of `session:open`, shared by main (session-open.ts), the phone (remote-shim.ts) and the
// renderer's fill (session-fill.ts). Types only; here because renderer code does not import from main/.
import type { TranscriptPageResult } from './types';

/** One push as a screen would receive it live: replayed through the same handler. */
export interface Push { type: string; payload: unknown }

export interface OpenRequest {
  sessionId: string;
  /** Where this screen got to in this session, from the last open or live push it saw. */
  have?: { epoch?: string; seq?: number } | null;
  /** Phone only: how far the terminal has drawn. Present (even empty) means "send the terminal too". */
  pty?: { epoch?: string; units?: number } | null;
  /** A resumed Claude Code session's transcript, for the moments the computer cannot find the file by itself. */
  claudeSessionId?: string;
  projectSlug?: string;
  /** Refresh: ignore `have` and send a fresh page. */
  fresh?: boolean;
  /**
   * Phone only: just add the phone to this session's terminal stream and answer at once (no page read, chat not
   * subscribed); frames carry epoch + offset so they draw before the ordinary open fills the chat.
   */
  ptyOnly?: boolean;
}

interface OpenFacts {
  /** A turn is in flight, as the record folded it. A page read from disk cannot say. */
  working: boolean;
  // No `attention` field: a late screen gets it from the fill's own events, where the reducer reads it.
}

export type OpenReply =
  | {
    ok: true;
    epoch: string;
    headSeq: number;
    resume: 'events' | 'page';
    before: Push[];
    page: TranscriptPageResult | null;
    after: Push[];
    facts: OpenFacts;
    pty?: { epoch: string; offset: number; data: string; reset: boolean };
    /** Mesh watching only: the HOST app's own session id for this chat. Every push and page event inside this answer names that id. A watching window takes it as its tab's id;
     *  if the chat is later started again under another id, mesh-remote-chats.ts rewrites that one to the tab's. Absent on a local `session:open`. */
    hostSessionId?: string;
    /** Mesh watching only: which OPEN of the chat this is on the running device (a fresh token per session start). A "closed" mark names it, so a close of an older open can never close a newer one. */
    hostInstance?: string;
  }
  | { ok: false; error: string; gone?: boolean };


/** The answer to a `ptyOnly` ask: the terminal's cut and nothing else (it rides the same channel, so a caller that asked for it reads it as this). */
export type PtyOnlyReply =
  | { ok: true; ptyOnly: true; epoch: string; pty?: { epoch: string; offset: number; data: string; reset: boolean } }
  | { ok: false; error: string; gone?: boolean };
