// session-open-types.ts — the ask and the answer of `session:open`, shared by the computer (main/session-open.ts), the phone's page
// (remote-shim.ts) and the renderer's fill (state/session-fill.ts). Types only: nothing here runs.
//
// WHY here and not in main/ (one-core R5-2): the renderer applies the answer, and renderer code does not import from main/.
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
   * Phone only (one-core sync-fix2): answer with the terminal alone, at once. No page is read, nothing is held, and the chat is NOT subscribed; the phone
   * is only added to this session's terminal stream (frames carry epoch + offset, so they can be drawn before the chat is filled). The ordinary open
   * follows and fills the chat.
   */
  ptyOnly?: boolean;
}

interface OpenFacts {
  /** A turn is in flight, as the record folded it. A page read from disk cannot say. */
  working: boolean;
  // WHY no `attention` (sync-fix3): it was sent and applied nowhere. A late screen gets stalled / error / stuck from the fill's own events (the tail, the
  // `attention` live fact), which is where the reducer reads them, so a second copy here could only disagree.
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
    /** Mesh watching only: the HOST app's own session id for this chat. Every push and page event inside this answer names that id, so a watching window uses it as the chat's id
     *  on this device (no rewriting of the events). Absent on an ordinary local `session:open`. */
    hostSessionId?: string;
    /** Mesh watching only: which OPEN of the chat this is on the running device (a fresh token per session start). A "closed" mark names it, so a close of an older open can never close a newer one. */
    hostInstance?: string;
  }
  | { ok: false; error: string; gone?: boolean };


/** The answer to a `ptyOnly` ask: the terminal's cut and nothing else (it rides the same channel, so a caller that asked for it reads it as this). */
export type PtyOnlyReply =
  | { ok: true; ptyOnly: true; epoch: string; pty?: { epoch: string; offset: number; data: string; reset: boolean } }
  | { ok: false; error: string; gone?: boolean };
