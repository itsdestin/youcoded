// submit-outgoing.ts — put a built chat message on its way, and draw its bubble (one-core R5-4b).
//
// WHY this is its own file: the composer and "Send again" must send in EXACTLY the same way (same bubble, same id, same file spacing), and "Send again"
// has no composer to borrow from. The composer keeps what is its own — the draft, the toasts, the slash commands — and hands the transport here.
//
// Every send carries an id the screen makes up (`newSendId`). The computer's record notes the ids it received, so a screen that loses its connection
// mid-send can ask afterwards whether the message arrived (state/send-reconcile.ts) instead of guessing. It is NEVER resent by itself.
import type { ChatAction, SessionChatState } from './chat-types';
import type { NativeSendResult } from '../../shared/types';
import type { ConversationQueueReply } from '../../shared/conversation-queue-channel-types';
import { sendChatMessage } from '../components/native-send';
import { newSendId } from './send-ids';
import { SEND_CHECK_EVENT } from './send-reconcile';
import { runPending, optimisticScreen } from './pending-action';
import { requestClaudeControl } from './claude-control';
import { screenInputBlock } from './pty-input-gate';
import { pendingQueueSend, savePendingQueueSend, clearPendingQueueSend, allPendingQueueSends } from './pending-queue-send';
import { getNativeStartup } from './native-startup-store';
import { nativeStartupBlocked } from '../../shared/native-startup';
import { reportSendFailure } from './native-send-copy';
import { raiseNotice } from './raise-notice';
import { keep as keepStranded, currentTabFor, isGone, noteNoticed } from './stranded-text';
import { SEND_HELD_BACK, movingSentence, CHAT_COULDNT_TAKE_MESSAGE, CHAT_NOT_ANSWERING, MESSAGE_NOT_SENT_BACK_IN_BOX, MESSAGE_UNSURE, MESSAGE_UNSURE_BACK_IN_BOX } from '../utils/notice-words';
import { announce } from '../utils/announce';
import { onLateDelivered } from './watch-state';
import { noteNotSent, clearNotSent } from './watch-not-sent';

/** The gap between attached-file paths sent to Claude Code: longer than Ink's 500 ms paste window, so each path is its own paste (verified on a 4-image send). */
const FILE_GAP_MS = 600;

export interface OutgoingSend {
  sessionId: string;
  provider: 'claude' | 'native' | undefined;
  /** The sanitized text (`buildOutgoingMessage(...).ptyText`). */
  ptyText: string;
  originalText?: string;
  /** The bubble's text (`.content`: the file paths then the text). */
  content: string;
  /** Exact attached-file paths. */
  paths: string[];
  dispatch: (action: ChatAction) => void;
  /** Native only (one-core R6-2): draw the bubble BEFORE the computer answers. The caller says yes only on a phone whose conversation is idle, where the
   *  computer would draw the very same bubble: a send that finds a turn running is queued by the computer and drawn from its queue, never as a bubble here. */
  instant?: boolean;
  /** A recoverable old bubble is replaced only once the new request is accepted/uncertain. */
  replaceSendId?: string;
  /** The id of a bubble already drawn for this message (a past chat continued on the phone draws it on the tap,
   *  before the chat has started). The send reuses it, so the bubble is not drawn a second time. */
  sendId?: string;
  /** Claude Code queue: this screen's copy says the conversation is idle (canDrawSendNow), so the bubble goes up at once. */
  drawNow?: boolean;
}

/**
 * May a native send be drawn before the computer answers? Only when this screen's own copy of the record says nothing is going on: no turn, no tool, no
 * waiting message. A busy conversation makes the computer QUEUE the message and draw it in its own queue strip (rows with Cancel and Send-now that only the
 * computer's queue can honour), so nothing is drawn here for it; and a screen that is a moment behind a turn that started elsewhere must not flash a bubble
 * that the strip then replaces. Anything this does not clear waits for the answer, exactly as before.
 */
export function canDrawSendNow(session: Pick<SessionChatState, 'isThinking' | 'currentTurnId' | 'activeTurnToolIds' | 'queuedMessages'> | undefined): boolean {
  return !!session && !session.isThinking && !session.currentTurnId && session.activeTurnToolIds.size === 0 && session.queuedMessages.length === 0;
}

/** A reply-less Claude Code send still has no echo this long after the write: ask the computer's record whether it got the message (a refused terminal write says nothing else). */
export const CC_SEND_CHECK_MS = 6000;

/**
 * Send a message to a Claude Code session: the bubble goes up BEFORE the write (the transcript confirms it once Claude Code records the line), the
 * file paths follow one paste apart, and the text goes last with the id, so the computer notes it once the write is accepted.
 */
export function sendToClaudeCode(o: OutgoingSend): string {
  const sendId = o.sendId ?? newSendId();
  if (typeof window.claude.session.queue?.action === 'function') {
    void sendViaHostQueue(o,sendId);
    return sendId;
  }
  return sendToClaudeLegacy(o,sendId);
}

/** How long a send waits for the conversation's queue to come ready before saying it could not send. */
const QUEUE_READY_WAIT_MS = 10000;
const QUEUE_READY_RETRY_MS = 1000;
/**
 * Ask whether the conversation's queue can take a message, asking again for a short while when it says it is only not
 * ready YET (`retryable`). WHY (2026-11-07, "Queue identity is not ready"): that is usually a moment — the helper inside
 * Claude Code catching up after the computer wakes, or the conversation being linked — and the computer now repairs both
 * by itself; answering the first "not yet" with a failure turned that moment into a refused message. A lasting refusal is
 * answered at once. Sends pressed during the wait share it (and go out in order), so they never start parallel loops.
 * Nothing is sent while asking.
 */
const identityWaits = new Map<string, Promise<ConversationQueueReply>>();
function readyQueueIdentity(sessionId: string): Promise<ConversationQueueReply> {
  const waiting = identityWaits.get(sessionId);
  if (waiting) return waiting;
  const wait = (async () => {
    const deadline = Date.now() + QUEUE_READY_WAIT_MS;
    for (;;) {
      const reply = await window.claude.session.queue.action(sessionId, { kind: 'identity' });
      if (!('retryable' in reply && reply.retryable) || Date.now() >= deadline) return reply;
      await new Promise(resolve => setTimeout(resolve, QUEUE_READY_RETRY_MS));
    }
  })().finally(() => identityWaits.delete(sessionId));
  identityWaits.set(sessionId, wait);
  return wait;
}

// WHY: identical text is valid new intent while a previous send awaits its acknowledgement.
// Only settled-unknown persisted requests are retry candidates; reload intentionally resets this set.
const inFlightQueueSends = new Set<string>();
/** Watching another device's chat: a reply that says the host did NOT take the message tells the strip above the box (watch-not-sent.ts); the words stay in the box. Ordinary replies carry no `notSent`. */
const noteIfNotSent = (sessionId: string, r: unknown): void => { const n = (r as { notSent?: { reason?: unknown } } | null)?.notSent; if (n && typeof n.reason === 'string') noteNotSent(sessionId, n.reason); };
async function sendViaHostQueue(o: OutgoingSend, sendId: string): Promise<void> {
  let allowLegacyFallback=false; let activeSendId: string | undefined; let drawnSendId: string | undefined;
  // The instant bubble comes down whenever this send ends up NOT in the queue (refused, fallen back, unknown).
  const undraw=()=>{if(drawnSendId){o.dispatch({type:'SEND_DISCARD',sessionId:o.sessionId,sendId:drawnSendId});drawnSendId=undefined;}};
  try {
    // The same draft resumes its saved send (same sendId: the queue cannot take it twice). A different draft is never held
    // back by an older unconfirmed one any more; that one is settled by asking the queue once this send is on its way.
    // WHY (run 19, rig F7: Enter on the old tab after its session had ended, before the watch tab was named, lost the words): a tab the engine has ended has no session to take a message. The ordinary "no queue, use the terminal" fallback below would write to a session
    // that no longer exists, and the bubble would say sent. It is refused like any send in a chat that is moving: the words go back in the box (they follow the tab to its replacement) with the usual sentence.
    if (isGone(o.sessionId)) throw new QueueSendNotice(CHAT_COULDNT_TAKE_MESSAGE, false, true);
    let request=pendingQueueSend(o.sessionId,o.originalText??o.ptyText,o.paths,inFlightQueueSends);
    // WHY draw now (Destin, 2026-10-22: "the message should appear when i send it"): before the queue, the terminal path drew
    // the bubble at Send; the queue path drew nothing until Claude Code recorded the line. Only an idle conversation gets one
    // (a busy one shows the message in the queue strip instead), never a slash command (it may get no echo), and the
    // 'queue' transport keeps the terminal's retry Enter away from it. Confirmed by identity (QUEUE_SYNCED `bound`).
    if(o.drawNow&&!(o.originalText??o.ptyText).trimStart().startsWith('/')){drawnSendId=request?.payload.sendId??sendId;o.dispatch({type:'USER_PROMPT',sessionId:o.sessionId,content:o.content,timestamp:Date.now(),attachments:o.paths,sendId:drawnSendId,sendTransport:'queue'});}
    if(!request){
     allowLegacyFallback=true;
     const identity = await readyQueueIdentity(o.sessionId);
     allowLegacyFallback=false;
     if (identity.status === 'unavailable') { undraw(); sendToClaudeLegacy(o,sendId); return; }
     if (identity.status !== 'identity') {
      // WHY plain words, and the computer's own reason in the log: its reasons are written for diagnosis ("Stale send
      // epoch"), and one fixed sentence for every cause had made a stuck chat impossible to tell apart.
      console.warn('[queue] not ready:', identity);
      noteIfNotSent(o.sessionId, identity);
      throw new QueueSendNotice('retryable' in identity && identity.retryable
        ? CHAT_NOT_ANSWERING
        : CHAT_COULDNT_TAKE_MESSAGE, false);
     }
     request={kind:'enqueue',queueId:identity.identity.queueId,payload:{sendEpoch:identity.identity.sendEpoch,sendId,originalText:o.originalText??o.ptyText,attachments:[...o.paths],displayContent:o.content}};
     savePendingQueueSend(o.sessionId,request);
    }
    activeSendId=request.payload.sendId; inFlightQueueSends.add(activeSendId);
    const result = await window.claude.session.queue.action(o.sessionId,request);
    if (result.status === 'queued') {clearNotSent(o.sessionId);clearPendingQueueSend(o.sessionId,request);void settleSavedQueueSends(o.sessionId);return;} // host strip/transcript only
    if (result.status === 'unavailable') throw new QueueSendNotice(MESSAGE_UNSURE, true);
    // WHY plain words (the computer's reason goes to the console and its log): a refusal never queued the message; any
    // other answer may have, so the person checks before sending again rather than risking a double.
    console.warn('[queue] send not accepted:', result);
    noteIfNotSent(o.sessionId, result);
    // watching another device's chat: a plain, specific reason when the engine gave one (too long, a file it will not take); never a generic cause invented
    // a move in progress says its own sentence (the same words a send to an assistant chat gets), with the device's name
    const heldFor = (result as { heldFor?: string }).heldFor;
    if (heldFor) throw new QueueSendNotice(movingSentence(heldFor), false, true);
    const why = (result as { notSent?: { reason?: string } }).notSent?.reason;
    const watchedSentence = why === 'too-big' ? SEND_HELD_BACK['too-big'] : why === 'attachment-refused' || why === 'mention-refused' ? SEND_HELD_BACK['not-allowed'] : undefined;
    throw result.status === 'rejected'
      ? new QueueSendNotice(watchedSentence ?? CHAT_COULDNT_TAKE_MESSAGE, false)
      : new QueueSendNotice(MESSAGE_UNSURE, true);
  } catch (error) {
    // A settled failure is already a recovery candidate, even while the notice module loads.
    if(activeSendId){inFlightQueueSends.delete(activeSendId);activeSendId=undefined;}
    const unsupported=error as {code?:unknown;channel?:unknown};
    if(allowLegacyFallback&&unsupported?.code==='REMOTE_UNSUPPORTED'&&unsupported.channel==='session:queue-action'){undraw();sendToClaudeLegacy(o,sendId);return;}
    undraw();
    // No legacy Enter after an uncertain action. Existing notice + unsent refill is deliberate,
    // not a fabricated history row matching transformed file-read instruction text.
    if (error instanceof QueueSendNotice && !error.strip) {
      const { announce } = await import('../utils/announce');
      announce(error.message);
    } else {
      // WHY the console: anything that is not one of our own sentences is the computer's or the connection's technical text (A5).
      if (!(error instanceof QueueSendNotice)) console.warn('[queue] send ended unclearly:', error);
      raiseNotice(o.sessionId, 'warn', 'send-unconfirmed', MESSAGE_UNSURE, { leave: 'resolved' });
    }
    // WHY the words are kept when no box took them, for a chat that is moving (run 19 chunk B): the window swaps the chat's tab for a watch tab within a fraction of a second of the move, so the box this answer is for may be gone
    // already and the put-back finds nobody. They wait for the tab that replaced it (state/stranded-text.ts); a refused send in a chat that is NOT moving keeps its existing saved-send recovery.
    // WHY the third value (rig f46c8ffa0: on the desktop the words came back with no sentence): a refusal that only used the app's brief toast (a QueueSendNotice that is not the strip kind) gave the words back silently once the toast went. Any refusal that gives the words back now says the one sentence on the strip.
    putWordsBack({ sessionId: o.sessionId, text: o.originalText ?? o.ptyText, paths: o.paths }, isGone(o.sessionId) || (error instanceof QueueSendNotice && error.moving), error instanceof QueueSendNotice && !error.strip);
  } finally { if(activeSendId)inFlightQueueSends.delete(activeSendId); }
}


/**
 * The ONE rule for words a refused send hands back (Claude Code chats and assistant chats alike): offer them to the box of the chat's current tab; if no box takes them and the chat moved away (or is moving), keep them for the tab that replaces it.
 * A move that is happening ("movedAway") also says the usual "not sent, back in the box" sentence on the tab, and remembers it so the replacement says it again. A refusal for any other reason keeps its own sentences and recovery.
 * WHY one function (rig run 19: the assistant-chat path kept its own copy of this logic and lost the words to a tab that no longer existed): the words end up in a box on the typing device or are recorded once, never neither.
 */
export function putWordsBack(w: { sessionId: string; text: string; paths: string[] }, movedAway: boolean, tellIfRestored = false): boolean {
  const detail: { sessionId: string; text: string; paths: string[]; restored?: boolean } = { sessionId: currentTabFor(w.sessionId), text: w.text, paths: [...w.paths] };
  window.dispatchEvent(new CustomEvent(RESTORE_UNSENT_EVENT, { detail }));
  if (!detail.restored && movedAway) keepStranded(detail.sessionId, { text: detail.text, paths: detail.paths, sent: true });
  // WHY the strip too (run 19 chunk B: the sentence never appeared, even when the words came back): a person whose message did not go because the chat was moving is told, in the chat it was for, in the words every other not-sent message uses
  else if (detail.restored && (movedAway || tellIfRestored)) {
    raiseNotice(detail.sessionId, 'warn', 'send-restored', MESSAGE_NOT_SENT_BACK_IN_BOX, { leave: 'resolved' });
    // WHY only while the tab can still be replaced (rig: the laptop, the TAKER, showed this sentence six times): once the answer names the replacement tab (detail.sessionId differs from the tab that sent) the swap is over, and a remembered sentence would be raised again on the next tab that
    // replaces this one, which on a later move is the OTHER device's takeover. noteHandedOver raises it for a tab at most once and only within a few seconds.
    if (detail.sessionId === w.sessionId) noteNoticed(detail.sessionId);
  }
  return !!detail.restored;
}

function sendToClaudeLegacy(o: OutgoingSend, sendId: string): string {
  // WHY: plugin prompts do not expand @file mentions. Keep every @-bearing message on the CLI composer
  // path before dispatch rather than guessing its evolving mention grammar (emails safely take that path too).
  const direct = o.paths.length === 0 && !!o.ptyText && !o.ptyText.includes('@') && !o.ptyText.trimStart().startsWith('/') && typeof window.claude.session.control === 'function';
  o.dispatch({ type: 'USER_PROMPT', sessionId: o.sessionId, content: o.content, timestamp: Date.now(), attachments: o.paths, sendId, ...(direct ? { sendTransport: 'direct' as const } : {}) });
  if (direct) {
    void requestClaudeControl(o.sessionId, { kind: 'send-text', text: o.ptyText, sendId }).then((result) => {
      if (result.status === 'unavailable') {
        // The transport has positively proved no operation was dispatched. Recheck focus after the round trip.
        if (screenInputBlock(o.sessionId)) { o.dispatch({ type: 'SEND_NOTE', sessionId: o.sessionId, sendId, note: 'not-sent' }); return; }
        o.dispatch({ type: 'SEND_TRANSPORT', sessionId: o.sessionId, sendId, transport: 'pty' });
        window.claude.session.sendInput(o.sessionId, o.ptyText + '\r', undefined, sendId);
      } else if (result.status === 'unknown' || result.status === 'rejected') {
        noteIfNotSent(o.sessionId, result);
        o.dispatch({ type: 'SEND_NOTE', sessionId: o.sessionId, sendId, note: result.status === 'unknown' ? 'unsure' : 'not-sent' });
      }
    });
    if (optimisticScreen()) setTimeout(() => window.dispatchEvent(new CustomEvent(SEND_CHECK_EVENT)), CC_SEND_CHECK_MS);
    return sendId;
  }
  o.paths.forEach((p, idx) => {
    setTimeout(() => { window.claude.session.sendInput(o.sessionId, p + ' '); }, idx * FILE_GAP_MS);
  });
  // The pty worker splits text + \r with a gap so Enter is not swallowed by Ink's paste buffer. An attachments-only send is just "\r".
  setTimeout(() => { window.claude.session.sendInput(o.sessionId, o.ptyText + '\r', undefined, sendId); }, o.paths.length * FILE_GAP_MS);
  // One-core R6-2: the bubble is already up (instant); a phone also checks once, a few seconds on, that the computer's terminal took the write. A bubble the echo
  // has confirmed by then costs nothing (nothing is asked); one it has not gets the computer's answer on it ("This didn't send" + Send again). Nothing is resent.
  if (optimisticScreen()) setTimeout(() => window.dispatchEvent(new CustomEvent(SEND_CHECK_EVENT)), o.paths.length * FILE_GAP_MS + CC_SEND_CHECK_MS);
  return sendId;
}

/**
 * What a native send came to:
 *  - `sent` / `queued`: the host answered (a queued one is drawn from the host's own queue, not here);
 *  - `failed`: the host refused it, or the request never left (the caller says so and keeps the draft);
 *  - `unsure`: the request left and no answer came (the connection dropped, or it timed out): the host MAY have it. The bubble is drawn with a note,
 *    and the record is asked what it got (state/send-reconcile.ts). Nothing is resent.
 */
export type NativeOutcome =
  | { status: 'sent' | 'queued'; sendId: string }
  | { status: 'failed'; result: NativeSendResult | undefined; sendId: string }
  | { status: 'unsure'; sendId: string };

export async function sendToNative(o: OutgoingSend): Promise<NativeOutcome> {
  const sendId = o.sendId ?? newSendId();
  if (nativeStartupBlocked(getNativeStartup(o.sessionId))) return { status: 'failed', result: { status: 'failed', reason: 'initializing' }, sendId };
  // WHY (native chats, same gap as Claude Code chats: a tab the engine has ended while the chat moves has no session to take a message): refused as moving, nothing is written, the caller puts the words back. Same rule as sendViaHostQueue.
  if (isGone(o.sessionId)) return { status: 'failed', result: { status: 'failed', reason: 'moving' }, sendId };
  if (o.instant && !o.replaceSendId) return sendToNativeNow(o, sendId);
  const replaceOld = () => { if (o.replaceSendId) o.dispatch({ type: 'SEND_DISCARD', sessionId: o.sessionId, sendId: o.replaceSendId }); };
  let result: NativeSendResult | undefined;
  let unknown = false;
  try {
    result = await sendChatMessage('native', o.sessionId, o.ptyText, o.paths, sendId);
  } catch (err) {
    console.error('native send invoke rejected:', err);
    unknown = !!(err as { outcomeUnknown?: boolean } | null)?.outcomeUnknown;
  }
  if (unknown) {
    replaceOld();
    o.dispatch({ type: 'USER_PROMPT', sessionId: o.sessionId, content: o.content, timestamp: Date.now(), attachments: o.paths, sendId });
    o.dispatch({ type: 'SEND_NOTE', sessionId: o.sessionId, sendId, note: 'unsure' });
    // The connection may be fine (a slow answer): ask now. If it dropped, the reconnect asks again.
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(SEND_CHECK_EVENT));
    return { status: 'unsure', sendId };
  }
  if (!result || result.status === 'failed') { if (result?.status === 'failed' && result.reason === 'not-reachable') noteNotSent(o.sessionId, 'host-offline'); else if (!result) noteNotSent(o.sessionId, 'no-answer'); return { status: 'failed', result, sendId }; }
  clearNotSent(o.sessionId);
  // WHY before the replacement bubble: discarding it afterward would clear the new turn's spinner.
  replaceOld();
  // A 'sent' answer gets the optimistic bubble (nothing is streaming, so its position is already right); a 'queued' one draws nothing here: the
  // computer holds the queue and says so (`session:live`, kind `queue`), and every screen's strip is drawn from that.
  if (result.status !== 'queued') {
    o.dispatch({ type: 'USER_PROMPT', sessionId: o.sessionId, content: o.content, timestamp: Date.now(), attachments: o.paths, sendId });
  }
  return { status: result.status === 'queued' ? 'queued' : 'sent', sendId };
}

/**
 * The instant native send (phone, idle conversation): the bubble goes up first, then the computer answers.
 *   sent   -> the bubble stays (pending until the transcript echoes it, as ever);
 *   queued -> the computer found a turn running after all: it holds the message and draws its own queue strip, so the bubble comes down;
 *   failed -> the bubble comes down and the caller (the composer) says so and keeps the draft;
 *   no answer -> the bubble stays with "Not sure this was sent" and the record is asked (state/send-reconcile.ts); nothing is resent.
 */
async function sendToNativeNow(o: OutgoingSend, sendId: string): Promise<NativeOutcome> {
  let outcome: NativeOutcome = { status: 'sent', sendId };
  const bubble = (): ChatAction => ({ type: 'USER_PROMPT', sessionId: o.sessionId, content: o.content, timestamp: Date.now(), attachments: o.paths, sendId });
  await runPending({
    key: `send:${sendId}`,
    sessionId: o.sessionId,
    apply: () => o.dispatch(bubble()),
    async send() {
      let result: NativeSendResult | undefined;
      try {
        result = await sendChatMessage('native', o.sessionId, o.ptyText, o.paths, sendId);
      } catch (err) {
        if ((err as { outcomeUnknown?: boolean } | null)?.outcomeUnknown) throw err;
        console.error('native send invoke rejected:', err);
      }
      if (!result || result.status === 'failed') { outcome = { status: 'failed', result, sendId }; return { undo: { kind: 'refused' } }; }
      if (result.status === 'queued') { outcome = { status: 'queued', sendId }; return { undo: { kind: 'redirected' } }; }
      return 'answered';
    },
    undo: () => o.dispatch({ type: 'SEND_DISCARD', sessionId: o.sessionId, sendId }),
    // The answer never came: the message MAY be there. Its own note and the record's check settle it (the same path as a send that was not instant).
    handOff() {
      outcome = { status: 'unsure', sendId };
      o.dispatch({ type: 'SEND_NOTE', sessionId: o.sessionId, sendId, note: 'unsure' });
      if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(SEND_CHECK_EVENT));
    },
    check: () => 'present',
  });
  return outcome;
}

export function retainFailedOutgoing(o: OutgoingSend, out: Extract<NativeOutcome, { status: 'failed' }>): void {
  // WHY a recoverable note: never overwrite a newer draft or silently discard the earlier text/files.
  o.dispatch({ type: 'UNSENT_RETAINED', sessionId: o.sessionId, content: o.content, timestamp: Date.now(), attachments: o.paths,
    sendId: out.sendId, note: out.result ? 'not-sent' : 'unsure' });
  if (!out.result && typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(SEND_CHECK_EVENT));
}

/** The words and files of a sent bubble, back out of it (the bubble's content is the file paths, then the text). */
export function splitSentContent(content: string, attachments: readonly string[] | undefined): { ptyText: string; paths: string[] } {
  const paths = [...(attachments ?? [])];
  let text = content;
  const used: string[] = [];
  for (const p of paths) {
    if (!text.startsWith(p)) break;
    text = text.slice(p.length).replace(/^ /, '');
    used.push(p);
  }
  return { ptyText: text, paths: used };
}

/** Fired by Discard so the composer can take the words back (InputBar listens). Never carries anything that sends.
 *  The listener sets `detail.restored` when it took them, so a caller can tell (it only takes them into an empty box). */
export const RESTORE_UNSENT_EVENT = 'youcoded:restore-unsent-text';

// WHY exported: the photo-only screen list (dev/workbench/ToastPractice) shows this toast with these very words, so the picture cannot drift from the app.
export const LOST_SEND_NOTICE = MESSAGE_NOT_SENT_BACK_IN_BOX;

/**
 * A send that ended unclearly or refused. `strip` says which notice it is: the "can't tell if it was sent" family goes to the chat's
 * strip with the one shared sentence (the computer's own wording never reaches the screen); the two "your message wasn't sent"
 * refusals (chat not answering yet / chat couldn't take it) keep their floating notice, they are held-back notices.
 */
class QueueSendNotice extends Error {
  constructor(message: string, readonly strip: boolean, readonly moving = false) { super(message); }
}

let settling: Promise<void> | null = null;

/**
 * Settle the saved Claude Code sends whose answer never came (2026-10-22 phone reliability, cause 4): ask the conversation's
 * queue whether it ever accepted each one. Accepted: forget it. Not accepted, or the queue can no longer tell: its words go
 * back into that conversation's empty message box and it is forgotten; if the box is not empty (or not on screen) it waits for
 * the next check. A conversation that no longer exists is forgotten. No answer at all (no connection): nothing changes.
 * Never sends anything. Runs on a reconnect, at start and after a successful send; one run at a time.
 */
export function settleSavedQueueSends(onlySessionId?: string): Promise<void> {
  if (settling) return settling;
  settling = (async () => {
    const queue = (window.claude?.session as { queue?: { action?: (s: string, a: unknown) => Promise<any> } } | undefined)?.queue;
    if (typeof queue?.action !== 'function') return;
    for (const { sessionId, request } of allPendingQueueSends()) {
      if (onlySessionId && sessionId !== onlySessionId) continue;
      if (inFlightQueueSends.has(request.payload.sendId)) continue;
      let reply: any;
      try { reply = await queue.action(sessionId, { kind: 'lookup', queueId: request.queueId, sendId: request.payload.sendId }); }
      catch { continue; } // no answer: ask again next time
      if (reply?.status === 'lookup' && reply.found && reply.identity?.sendEpoch === request.payload.sendEpoch) {
        clearPendingQueueSend(sessionId, request);
        continue;
      }
      // WHY keep on any other answer (branch review F1/F6): 'unavailable' is also what a conversation whose queue the computer has
      // not set up again yet says, and a computer older than `lookup` answers 'rejected'. Neither says whether the words arrived,
      // so the saved send stays — the same words sent again still reuse its id, which is what stops a double delivery.
      if (reply?.status !== 'lookup') continue;
      const sure = reply?.status === 'lookup' && reply.identity?.sendEpoch === request.payload.sendEpoch;
      const detail: { sessionId: string; text: string; paths: string[]; restored?: boolean } = { sessionId, text: request.payload.originalText, paths: [...request.payload.attachments] };
      window.dispatchEvent(new CustomEvent(RESTORE_UNSENT_EVENT, { detail }));
      if (!detail.restored) continue; // the box is busy or not on screen: kept for the next check, never lost
      clearPendingQueueSend(sessionId, request);
      // In THAT chat's strip (the loop knows which one it was for), not a toast over whichever chat is on screen.
      raiseNotice(sessionId, 'warn', 'send-restored', sure ? LOST_SEND_NOTICE : MESSAGE_UNSURE_BACK_IN_BOX, { leave: 'resolved' });
    }
  })().finally(() => { settling = null; });
  return settling;
}

/**
 * "Discard" on a message the computer provably never got: the words go back into the composer if it is empty (InputBar decides; it never overwrites a
 * draft), then the bubble goes. Sends nothing. Only ever called by the person pressing the button.
 */
export function discardUnsent(args: {
  sessionId: string;
  sendId: string;
  content: string;
  attachments: readonly string[] | undefined;
  dispatch: (action: ChatAction) => void;
}): void {
  const { ptyText } = splitSentContent(args.content, args.attachments);
  // WHY before the dispatch: nothing the person typed may vanish without a trace; the composer keeps it unless it already holds a draft.
  if (typeof window !== 'undefined' && ptyText.trim()) {
    window.dispatchEvent(new CustomEvent(RESTORE_UNSENT_EVENT, { detail: { sessionId: args.sessionId, text: ptyText } }));
  }
  args.dispatch({ type: 'SEND_DISCARD', sessionId: args.sessionId, sendId: args.sendId });
}

// WHY: the old bubble remains usable until admission; repeated presses must share that pending retry, not submit two new sends.
const pendingRetries = new Set<string>();

/**
 * "Send again" on a message that did not (or may not have) arrive: the old bubble goes and the same words go out as a NEW send. Only ever called
 * by the person pressing the button.
 */
export function sendAgain(args: {
  sessionId: string;
  sendId: string;
  provider: 'claude' | 'native' | undefined;
  content: string;
  attachments: readonly string[] | undefined;
  dispatch: (action: ChatAction) => void;
  onToast?: (message: string) => void;
}): void {
  const notify = args.onToast ?? announce;
  if (window.claude.session.canSend?.() === false) { notify('Not connected — the original message is still here.'); return; }
  const { ptyText, paths } = splitSentContent(args.content, args.attachments);
  const base: OutgoingSend = { sessionId: args.sessionId, provider: args.provider, ptyText, content: args.content, paths, dispatch: args.dispatch, replaceSendId: args.sendId };
  if (args.provider === 'native') {
    const key = JSON.stringify([args.sessionId, args.sendId]);
    if (pendingRetries.has(key)) return;
    pendingRetries.add(key);
    void sendToNative(base)
      .then(out => { if (out.status === 'failed') reportSendFailure(args.sessionId, out.result, notify); })
      .finally(() => { pendingRetries.delete(key); });
  } else {
    args.dispatch({ type: 'SEND_DISCARD', sessionId: args.sessionId, sendId: args.sendId });
    sendToClaudeCode(base);
  }
}

// ---------------------------------------------------------------- Destin, watching deck W-13, 2026-12-07: full parity
/** The host of a chat this window only watches confirmed a send AFTER this window had given up waiting and put the words back in the box: they are delivered. InputBar listens and empties the box if it still holds exactly those words. */
export const LATE_DELIVERED_EVENT = 'youcoded:late-delivered-text';
// WHY here: the saved send (same id) is what stops a second delivery; once the host's queue says it HAS the send, forget the saved copy and take the words back out of the box, so the person never sends the same message twice by hand.
if (typeof window !== 'undefined') {
  onLateDelivered((sessionId, sendIds) => {
    clearNotSent(sessionId);
    const mine = allPendingQueueSends().filter((p) => p.sessionId === sessionId && sendIds.includes(p.request.payload.sendId));
    // a native send has no saved request: its note is settled by asking the host's record (the check the reconnect also runs)
    window.dispatchEvent(new CustomEvent(SEND_CHECK_EVENT));
    void settleSavedQueueSends(sessionId).then(() => {
      for (const m of mine) {
        // only a send the queue now confirms was forgotten by settle (clearPendingQueueSend); one it could not confirm stays saved and its words stay in the box
        if (allPendingQueueSends().some((p) => p.sessionId === sessionId && p.request.payload.sendId === m.request.payload.sendId)) continue;
        window.dispatchEvent(new CustomEvent(LATE_DELIVERED_EVENT, { detail: { sessionId, text: m.request.payload.originalText, paths: [...m.request.payload.attachments] } }));
      }
    });
  });
}
