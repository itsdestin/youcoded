// submit-outgoing.ts — put a built chat message on its way, and draw its bubble.
//
// WHY this is its own file: the composer and "Send again" must send in EXACTLY the same way (same bubble, same id, same file spacing), and "Send again"
// has no composer to borrow from. The composer keeps what is its own — the draft, the toasts, the slash commands — and hands the transport here.
//
// Every send carries an id the screen makes up (`newSendId`). The computer's record notes the ids it received, so a screen that loses its connection
// mid-send can ask afterwards whether the message arrived (state/send-reconcile.ts) instead of guessing. It is NEVER resent by itself.
import { nextQueueNews } from './queue-news';
import { isUpdateNeededTab } from './update-needed-tabs';
import { noteSendFailed } from './chat-notice-store';
import type { ChatAction, SessionChatState } from './chat-types';
import type { NativeSendResult, SessionProvider } from '../../shared/types';
import type { ConversationQueueReply } from '../../shared/conversation-queue-channel-types';
import { sendNativeMessage } from '../components/native-send';
import { newSendId } from './send-ids';
import { SEND_CHECK_EVENT } from './send-reconcile';
import { runPending, optimisticScreen } from './pending-action';
import { notePreparingPicture } from './preparing-picture-store';
import { requestClaudeControl } from './claude-control';
import { screenInputBlock } from './pty-input-gate';
import { reusableSend, saveUnconfirmedSend, forgetUnconfirmedSend, allUnconfirmedSends, type UnconfirmedSend, messageArrived, isUnconfirmed, sendsOnTheirWay, LATE_DELIVERED_EVENT } from './unconfirmed-sends';
import { getNativeStartup } from './native-startup-store';
import { nativeStartupBlocked } from '../../shared/native-startup';
import { reportSendFailure } from './native-send-copy';
import { raiseNotice } from './raise-notice';
import { appendDraft, isGone, tabShowing } from './chat-draft';
import { SEND_HELD_BACK, movingSentence, CHAT_COULDNT_TAKE_MESSAGE, CHAT_NOT_ANSWERING, MESSAGE_NOT_SENT_BACK_IN_BOX, MESSAGE_UNSURE, MESSAGE_UNSURE_BACK_IN_BOX, QUEUE_REFUSED, attachmentGone } from '../utils/notice-words';
import { announce } from '../utils/announce';
import { holdStartingSend } from './starting-sends';
import { choseExit } from './declined-exit';
import { isWatchedChat, onLateDelivered } from './watch-state';
import { noteNotSent, clearNotSent } from './watch-not-sent';
import { noteSendRefused } from './send-refusal-log';
import { rememberMySend } from './take-back';
import { isClaudeCode, sendsThroughNativeChannel } from '../../shared/session-capabilities';

/** The gap between attached-file paths sent to Claude Code: longer than Ink's 500 ms paste window, so each path is its own paste (verified on a 4-image send). */
const FILE_GAP_MS = 600;

export interface OutgoingSend {
  sessionId: string;
  // WHY the real SessionProvider (was claude|native): sendToNative carries native AND antigravity sends (both answer native:send); callers pick the arm.
  provider: SessionProvider | undefined;
  /** The sanitized text (`buildOutgoingMessage(...).ptyText`). */
  ptyText: string;
  originalText?: string;
  /** The bubble's text (`.content`: the file paths then the text). */
  content: string;
  /** Exact attached-file paths. */
  paths: string[];
  dispatch: (action: ChatAction) => void;
  /** Native only: draw the bubble BEFORE the computer answers. The caller says yes only on a phone whose conversation is idle, where the
   *  computer would draw the very same bubble: a send that finds a turn running is queued by the computer and drawn from its queue, never as a bubble here. */
  instant?: boolean;
  /** A recoverable old bubble is replaced only once the new request is accepted/uncertain. */
  replaceSendId?: string;
  /** The id of a bubble already drawn for this message (a past chat continued on the phone draws it on the tap,
   *  before the chat has started). The send reuses it, so the bubble is not drawn a second time. */
  sendId?: string;
  /** Claude Code queue: this screen's copy says the conversation is idle (canDrawSendNow), so the bubble goes up at once. */
  drawNow?: boolean;
  /** Antigravity only: a turn is running on this screen's copy. The message then waits in the queue strip until the agent takes it (the recorded
   *  line draws the bubble), instead of drawing a bubble now. */
  midTurn?: boolean;
}

/**
 * May a native send be drawn before the computer answers? Only when this screen's own copy of the record says nothing is going on: no turn, no tool, no
 * waiting message. A busy conversation makes the computer QUEUE the message and draw it in its own queue strip (rows with Cancel and Send-now that only the
 * computer's queue can honour), so nothing is drawn here for it; and a screen that is a moment behind a turn that started elsewhere must not flash a bubble
 * that the strip then replaces. Anything this does not clear waits for the answer.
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
/** For a chat another device is starting for this send: its own start limit, so the answer is its, not a guess of ours. */
const QUEUE_STARTING_WAIT_MS = 60_000;
/**
 * Ask whether the conversation's queue can take a message, asking again for a short while when it says it is only not
 * ready YET (`retryable`): usually a moment (Claude Code's helper catching up after the computer wakes, or the
 * conversation being linked) that the computer repairs itself. A lasting refusal is answered at once. Sends pressed during the wait share it (and go out in order), so they never start parallel loops.
 * Nothing is sent while asking.
 */
const identityWaits = new Map<string, Promise<ConversationQueueReply>>();
const startingListeners = new Map<string, Set<() => void>>();
// WHY no time limit while `starting`: Claude Code is waiting on a question only the person can answer, and the message goes when they have.
function readyQueueIdentity(sessionId: string, onStarting: () => void): Promise<ConversationQueueReply> {
  const listeners = startingListeners.get(sessionId) ?? new Set<() => void>();
  startingListeners.set(sessionId, listeners.add(onStarting));
  const waiting = identityWaits.get(sessionId);
  if (waiting) return waiting;
  const wait = (async () => {
    let began = Date.now();
    let startingSince: number | undefined;
    for (;;) {
      const news = nextQueueNews(sessionId);
      const reply = await window.claude.session.queue.action(sessionId, { kind: 'identity' });
      const starting = 'starting' in reply && !!reply.starting;
      if (starting) { began = Date.now(); for (const tell of listeners) tell(); }
      // a watched chat's own start has its own limit, so the answer is the other device's, not a guess of ours
      if (!('retryable' in reply && reply.retryable) || (!starting && Date.now() >= began + QUEUE_READY_WAIT_MS) || (starting && isWatchedChat(sessionId) && Date.now() - (startingSince ??= Date.now()) + QUEUE_READY_RETRY_MS >= QUEUE_STARTING_WAIT_MS)) return reply;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([news, new Promise<void>(resolve => { timer = setTimeout(resolve, QUEUE_READY_RETRY_MS); })]);
      clearTimeout(timer);
    }
  })().finally(() => { identityWaits.delete(sessionId); startingListeners.delete(sessionId); });
  identityWaits.set(sessionId, wait);
  return wait;
}

/** Watching another device's chat: a reply that says the host did NOT take the message tells the strip above the box (watch-not-sent.ts); the words stay in the box. Ordinary replies carry no `notSent`. */
/** True when the reply came from the other device's side of a watched chat (only that carries `notSent`). */
const noteIfNotSent = (sessionId: string, r: unknown): boolean => { const n = (r as { notSent?: { reason?: unknown } } | null)?.notSent; if (!n || typeof n.reason !== 'string') return false; noteNotSent(sessionId, n.reason); return true; };
async function sendViaHostQueue(o: OutgoingSend, sendId: string): Promise<void> {
  let allowLegacyFallback=false; let activeSendId: string | undefined; let drawnSendId: string | undefined; let request: UnconfirmedSend['request'];
  let saved=false; // whether a copy of this send is stored for the later check
  // For the bubble kept when nothing is saved: the id the computer may know the message by, and whether an earlier,
  // unanswered attempt could have arrived.
  let keptSendId=sendId; let earlier=false; let elsewhere=false; // the refusal came from a watched chat's other device
  // The instant bubble comes down whenever this send ends up NOT in the queue (refused, fallen back, unknown).
  const undraw=()=>{if(drawnSendId){o.dispatch({type:'SEND_DISCARD',sessionId:o.sessionId,sendId:drawnSendId});drawnSendId=undefined;}};
  try {
    // The same draft resumes its saved send (same sendId: the queue cannot take it twice). A different draft is never held
    // back by an older unconfirmed one; that one is settled by asking the queue once this send is on its way.
    // WHY (run 19, rig F7: Enter on the old tab after its session had ended, before the watch tab was named, lost the words): a tab the engine has ended has no session to take a message. The ordinary "no queue, use the terminal" fallback below would write to a session
    // that no longer exists, and the bubble would say sent. It is refused like any send in a chat that is moving: the words go back in the box (they follow the tab to its replacement) with the usual sentence.
    if (isGone(o.sessionId)) throw new QueueSendNotice(isUpdateNeededTab(o.sessionId) ? SEND_HELD_BACK['update-needed'] : CHAT_COULDNT_TAKE_MESSAGE, false, true);
    request=reusableSend(true,o.sessionId,o.originalText??o.ptyText,o.paths)?.request;
    earlier=!!request; // a saved send whose answer never came: the queue may already hold it
    // Drawn at Send, not when Claude Code records the line. Only an idle conversation gets one
    // (a busy one shows the message in the queue strip instead), never a slash command (it may get no echo), and the
    // 'queue' transport keeps the terminal's retry Enter away from it. Confirmed by identity (QUEUE_SYNCED `bound`).
    const draw=()=>{if(o.drawNow&&!(o.originalText??o.ptyText).trimStart().startsWith('/')){drawnSendId=request?.payload.sendId??sendId;o.dispatch({type:'USER_PROMPT',sessionId:o.sessionId,content:o.content,timestamp:Date.now(),attachments:o.paths,sendId:drawnSendId,sendTransport:'queue'});}};
    draw();
    if(!request){
     allowLegacyFallback=true;
     let held: ReturnType<typeof holdStartingSend> | undefined;
     const identity = await readyQueueIdentity(o.sessionId, () => { if (!held) { undraw(); held = holdStartingSend({ sessionId: o.sessionId, sendId, text: o.originalText ?? o.ptyText, content: o.content, paths: o.paths }); } }).finally(() => held?.release());
     allowLegacyFallback=false;
     if (held?.cancelled()) return; // the person threw the waiting message away
     if (held && identity.status === 'identity') draw();
     if (identity.status === 'unavailable') { undraw(); sendToClaudeLegacy(o,sendId); return; }
     if (identity.status !== 'identity') {
      // Plain words on screen; the computer's own reason (written for diagnosis) goes to the log, or stuck chats
      // cannot be told apart.
      console.warn('[queue] not ready:', identity);
      // A message that waited out "No, exit" goes to its chat's box. WHY not a bubble: the chat closes and a bubble goes
      // with it, while a resumed chat opened again takes over the box's words.
      elsewhere = noteIfNotSent(o.sessionId, identity) || (!!held && choseExit(o.sessionId));
      throw new QueueSendNotice('retryable' in identity && identity.retryable
        ? CHAT_NOT_ANSWERING
        : CHAT_COULDNT_TAKE_MESSAGE, false);
     }
     request={kind:'enqueue',queueId:identity.identity.queueId,payload:{sendEpoch:identity.identity.sendEpoch,sendId,originalText:o.originalText??o.ptyText,attachments:[...o.paths],displayContent:o.content}};
    }
    saveUnconfirmedSend({sessionId:o.sessionId,sendId:request.payload.sendId,sent:request.payload.originalText,box:request.payload.originalText,paths:request.payload.attachments,request});
    rememberMySend(request.payload.sendId,request.payload.originalText,request.payload.attachments); // a Stop may hand these words back
    saved=true; keptSendId=request.payload.sendId;
    activeSendId=request.payload.sendId; sendsOnTheirWay.add(activeSendId);
    const result = await window.claude.session.queue.action(o.sessionId,request);
    // A refused FIRST attempt never queued it: forget the request, or every later press reuses its stale id and epoch and
    // is refused again. A refused retry says nothing about the first attempt: while the refusal may pass (or names a
    // missing file) the saved id stays, or the next try goes out under a new id and arrives twice. A lasting one would be
    // refused forever, so that goes too.
    // (a record already gone means the chat showed the message while its answer was out: left to the check in `catch`)
    if (result.status === 'rejected' && (!earlier || (!result.retryable && !result.missingFile)) && isUnconfirmed(request.payload.sendId)) { forgetUnconfirmedSend(request.payload.sendId); saved=false; sendsOnTheirWay.delete(request.payload.sendId); activeSendId=undefined; }
    if (result.status === 'queued' && result.duplicate) undraw(); // the running device had it already: the chat shows its one copy
    if (result.status === 'queued') {clearNotSent(o.sessionId);forgetUnconfirmedSend(request.payload.sendId);void settleSavedQueueSends(o.sessionId);return;} // host strip/transcript only
    if (result.status === 'unavailable') throw new QueueSendNotice(MESSAGE_UNSURE, true);
    // WHY plain words (the computer's reason goes to the console and its log): a refusal never queued the message; any
    // other answer, or an earlier unanswered attempt, may have, so the person checks before sending again.
    console.warn('[queue] send not accepted:', result);
    elsewhere = noteIfNotSent(o.sessionId, result);
    // watching another device's chat: a plain, specific reason when the engine gave one (too long, a file it will not take); never a generic cause invented
    // a move in progress says its own sentence (the same words a send to an assistant chat gets), with the device's name
    const heldFor = (result as { heldFor?: string }).heldFor;
    if (heldFor) throw new QueueSendNotice(movingSentence(heldFor), false, true);
    const why = (result as { notSent?: { reason?: string } }).notSent?.reason;
    const watchedSentence = why === 'too-big' ? SEND_HELD_BACK['too-big'] : why === 'update-needed' ? SEND_HELD_BACK['update-needed'] : why === 'attachment-refused' || why === 'mention-refused' ? SEND_HELD_BACK['not-allowed'] : undefined;
    const refused = result.status === 'rejected' && (!earlier || !!result.missingFile);
    throw result.status === 'rejected' && refused
      ? new QueueSendNotice(result.missingFile ? attachmentGone(result.missingFile.split(/[\\/]/).pop()!) : watchedSentence ?? (result.reason ? QUEUE_REFUSED[result.reason] : undefined) ?? CHAT_COULDNT_TAKE_MESSAGE, false)
      : new QueueSendNotice(MESSAGE_UNSURE, true);
  } catch (error) {
    // A settled failure is already a recovery candidate, even while the notice module loads.
    const left=activeSendId;
    if(activeSendId){sendsOnTheirWay.delete(activeSendId);activeSendId=undefined;}
    // the chat showed the message while its answer was still out: nothing is handed back and there is nothing to warn about
    if(left&&!isUnconfirmed(left)){undraw();return;}
    const unsupported=error as {code?:unknown;channel?:unknown};
    if(allowLegacyFallback&&unsupported?.code==='REMOTE_UNSUPPORTED'&&unsupported.channel==='session:queue-action'){undraw();sendToClaudeLegacy(o,sendId);return;}
    undraw();
    // No legacy Enter after an uncertain action. Existing notice + unsent refill is deliberate,
    // not a fabricated history row matching transformed file-read instruction text.
    if (error instanceof QueueSendNotice && !error.strip) {
      const { announce } = await import('../utils/announce');
      announce(error.message);
    } else {
      // WHY the console: anything that is not one of our own sentences is the computer's or the connection's technical text.
      if (!(error instanceof QueueSendNotice)) console.warn('[queue] send ended unclearly:', error);
      raiseNotice(tabShowing(o.sessionId), 'warn', 'send-unconfirmed', MESSAGE_UNSURE, { leave: 'resolved' });
    }
    // A refusal caused by the chat being on, or moving to, another device: the words join the chat's one draft (state/chat-draft.ts),
    // because the tab that would hold a "didn't send" bubble goes away. An unknown outcome (strip) is never called definite.
    const refusal = error instanceof QueueSendNotice && (error.moving || !error.strip);
    if (refusal) noteSendRefused(error.moving ? 'chat-moving' : 'host-refused', o.sessionId);
    const definite = refusal && ((error as QueueSendNotice).moving || elsewhere || isWatchedChat(o.sessionId) || isGone(o.sessionId));
    if (definite) { putWordsBack({ sessionId: o.sessionId, text: o.originalText ?? o.ptyText, paths: o.paths }); if (request) forgetUnconfirmedSend(request.payload.sendId); }
    else {
      const detail: { sessionId: string; text: string; paths: string[]; sendId: string; restored?: boolean } = { sessionId: o.sessionId, text: o.originalText ?? o.ptyText, paths: [...o.paths], sendId: keptSendId };
      window.dispatchEvent(new CustomEvent(RESTORE_UNSENT_EVENT,{detail}));
      // The box takes them only when this chat is on screen and empty; otherwise keep a bubble, or the message would be
      // gone from the screen. While a copy is saved, or after an earlier attempt, it may have arrived: "not sure".
      // 'queue' lets the host's queue claim the bubble by id if it has the message after all.
      if (!detail.restored) retainFailedOutgoing(o, { status: 'failed', result: saved || earlier ? undefined : { status: 'failed', reason: 'refused' }, sendId: keptSendId }, 'queue');
    }
  } finally { if(activeSendId)sendsOnTheirWay.delete(activeSendId); }
}


/**
 * The ONE rule for words a definitely-refused send hands back (Claude Code chats and assistant chats alike): they are added to the chat's draft (the live box when it shows it, else its saved copy),
 * never over what is there and never dropped, and the tab that shows the draft says "Your message wasn't sent. It's back in the box."
 * WHY one function and one store: the words are in a box on the typing device or recorded once, never neither.
 */
export function putWordsBack(w: { sessionId: string; text: string; paths: string[] }): void {
  appendDraft(w.sessionId, w.text, w.paths);
  // the sentence belongs to the tab that shows the draft now (the replacement, once the main process has named one)
  raiseNotice(tabShowing(w.sessionId), 'warn', 'send-restored', MESSAGE_NOT_SENT_BACK_IN_BOX, { leave: 'resolved' });
}

/** Claude Code's terminal route: each file path on its own, FILE_GAP_MS apart, then the text and Enter. */
export function typeIntoTerminal(sessionId: string, paths: readonly string[], text: string, sendId?: string): void {
  paths.forEach((p, idx) => {
    setTimeout(() => { window.claude.session.sendInput(sessionId, p + ' '); }, idx * FILE_GAP_MS);
  });
  // The pty worker splits text + \r with a gap so Enter is not swallowed by Ink's paste buffer. An attachments-only send is just "\r".
  setTimeout(() => { window.claude.session.sendInput(sessionId, text + '\r', undefined, sendId); }, paths.length * FILE_GAP_MS);
}

function sendToClaudeLegacy(o: OutgoingSend, sendId: string): string {
  // WHY: plugin prompts do not expand @file mentions. Keep every @-bearing message on the CLI composer
  // path before dispatch rather than guessing its evolving mention grammar (emails safely take that path too).
  const direct = o.paths.length === 0 && !!o.ptyText && !o.ptyText.includes('@') && !o.ptyText.trimStart().startsWith('/') && typeof window.claude.session.control === 'function';
  o.dispatch({ type: 'USER_PROMPT', sessionId: o.sessionId, content: o.content, timestamp: Date.now(), attachments: o.paths, sendId, ...(direct ? { sendTransport: 'direct' as const } : {}) });
  if (direct) {
    void requestClaudeControl(o.sessionId, { kind: 'send-text', text: o.ptyText, sendId }).then((result) => {
      if (result.status === 'accepted') o.dispatch({ type: 'SEND_NOTE', sessionId: o.sessionId, sendId, note: null, accepted: true });
      if (result.status === 'unavailable') {
        // The transport has positively proved no operation was dispatched. Recheck focus after the round trip.
        if (screenInputBlock(o.sessionId)) { o.dispatch({ type: 'SEND_NOTE', sessionId: o.sessionId, sendId, note: 'not-sent' }); noteSendFailed(o.sessionId); return; }
        o.dispatch({ type: 'SEND_TRANSPORT', sessionId: o.sessionId, sendId, transport: 'pty' });
        window.claude.session.sendInput(o.sessionId, o.ptyText + '\r', undefined, sendId);
      } else if (result.status === 'unknown' || result.status === 'rejected') {
        noteIfNotSent(o.sessionId, result);
        o.dispatch({ type: 'SEND_NOTE', sessionId: o.sessionId, sendId, note: result.status === 'unknown' ? 'unsure' : 'not-sent' });
        if (result.status === 'rejected') noteSendFailed(o.sessionId);
      }
    });
    if (optimisticScreen()) setTimeout(() => window.dispatchEvent(new CustomEvent(SEND_CHECK_EVENT)), CC_SEND_CHECK_MS);
    return sendId;
  }
  typeIntoTerminal(o.sessionId, o.paths, o.ptyText, sendId);
  // The bubble is already up; a phone also checks once, a few seconds on, that the computer's terminal took the write. A bubble the echo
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

/** WHY: a Claude Code or shell send must never reach native:send (they have their own transports). */
function assertNativeChannel(provider: SessionProvider | undefined): void {
  if (!sendsThroughNativeChannel(provider)) throw new Error(`sendToNative: ${String(provider)} has no native:send transport`);
}

/** For a chat another computer runs, the number stays with the words until that computer confirms them (state/unconfirmed-sends.ts). */
export async function sendToNative(o: OutgoingSend): Promise<NativeOutcome> {
  if (!isWatchedChat(o.sessionId)) return sendNativeAs(o, o.sendId ?? newSendId());
  const again = o.sendId ? undefined : reusableSend(false, o.sessionId, o.ptyText, o.paths)?.sendId;
  const sendId = o.sendId ?? again ?? newSendId();
  // the earlier try's "didn't send" bubble goes: this is the same message
  if (again) o.dispatch({ type: 'SEND_DISCARD', sessionId: o.sessionId, sendId });
  saveUnconfirmedSend({ sessionId: o.sessionId, sendId, sent: o.ptyText, box: o.originalText ?? o.ptyText, paths: [...o.paths] });
  sendsOnTheirWay.add(sendId);
  try {
    const out = await sendNativeAs(o, sendId);
    if (out.status === 'sent' || out.status === 'queued') forgetUnconfirmedSend(sendId);
    // the chat showed the message while its answer was still out: it is sent, whatever the answer said
    else if (!isUnconfirmed(sendId)) { clearNotSent(o.sessionId); return { status: 'sent', sendId }; }
    return out;
  } finally { sendsOnTheirWay.delete(sendId); }
}

async function sendNativeAs(o: OutgoingSend, sendId: string): Promise<NativeOutcome> {
  if (nativeStartupBlocked(getNativeStartup(o.sessionId))) return { status: 'failed', result: { status: 'failed', reason: 'initializing' }, sendId };
  // WHY (native chats, same gap as Claude Code chats: a tab the engine has ended while the chat moves has no session to take a message): refused as moving, nothing is written, the caller puts the words back. Same rule as sendViaHostQueue.
  if (isGone(o.sessionId)) return { status: 'failed', result: { status: 'failed', reason: isUpdateNeededTab(o.sessionId) ? 'update-needed' : 'moving' }, sendId };
  if (o.provider === 'antigravity') return sendToAntigravity(o, sendId);
  // A picture may be shrunk before the computer answers, so it is drawn at once on every screen, the computer's own too.
  const picture = o.drawNow && o.paths.some((path) => /\.(png|jpe?g|gif|webp)$/i.test(path));
  if ((o.instant || picture) && !o.replaceSendId) {
    if (!picture) return sendToNativeNow(o, sendId);
    const answered = notePreparingPicture(o.sessionId);
    return sendToNativeNow(o, sendId).finally(answered);
  }
  const replaceOld = () => { if (o.replaceSendId) o.dispatch({ type: 'SEND_DISCARD', sessionId: o.sessionId, sendId: o.replaceSendId }); };
  let result: NativeSendResult | undefined;
  let unknown = false;
  o.dispatch({ type: 'SEND_STARTED', sessionId: o.sessionId, sendId });
  try {
    assertNativeChannel(o.provider);
    result = await sendNativeMessage(o.sessionId, o.ptyText, o.paths, sendId);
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
    o.dispatch({ type: 'USER_PROMPT', sessionId: o.sessionId, content: o.content, timestamp: Date.now(), attachments: o.paths, sendId, accepted: true });
  }
  return { status: result.status === 'queued' ? 'queued' : 'sent', sendId };
}

/**
 * An Antigravity send. WHY its own path (not the native one): main stamps the user's line when it WRITES the request to agy (before agy answers),
 * so drawing the bubble only after the answer (native's way) would draw it twice. Here the bubble goes up FIRST, pending, and the recorded line confirms
 * it by content - the Claude Code way. If agy then refuses, main retracts that line (`message-undelivered`, state/agy-side-feed.ts) and the answer
 * says 'failed', so the caller keeps the draft: the words are never lost and never shown twice.
 * A message sent while a turn runs draws NO bubble at first: a row waits in the existing queue strip until the recorded line removes it and draws the
 * bubble where the transcript puts it. The line normally arrives BEFORE the send's answer, but the answer is what proves delivery, so when it lands
 * first the row is turned into the pending bubble right then (QUEUED_MESSAGE_SETTLED): a steered message never vanishes without a bubble.
 *   sent   -> bubble stays / the row becomes (or already became) the bubble;
 *   failed -> bubble (or row) comes down, the caller keeps the draft;
 *   unsure -> the message MAY have arrived: a bubble with "Not sure this was sent" and the record is asked; nothing is resent.
 */
async function sendToAntigravity(o: OutgoingSend, sendId: string): Promise<NativeOutcome> {
  if (o.replaceSendId) o.dispatch({ type: 'SEND_DISCARD', sessionId: o.sessionId, sendId: o.replaceSendId });
  if (!o.midTurn || o.replaceSendId) return sendToNativeNow({ ...o, replaceSendId: undefined }, sendId);
  // The same join native:send makes, so the recorded line matches the row by content.
  const content = [...o.paths, o.ptyText].filter(Boolean).join(' ');
  const queueId = `agy-${sendId}`;
  const dropRow = () => o.dispatch({ type: 'QUEUED_MESSAGE_REMOVED', sessionId: o.sessionId, queueId });
  o.dispatch({ type: 'QUEUED_MESSAGE_ADDED', sessionId: o.sessionId, queueId, content, timestamp: Date.now(), attachments: o.paths });
  let result: NativeSendResult | undefined;
  try {
    result = await sendNativeMessage(o.sessionId, o.ptyText, o.paths, sendId);
  } catch (err) {
    // WHY failed-without-an-answer for a plain rejection: main throws for "uncertain" (agy may have seen it), which the composer words as "can't tell"
    // and keeps the draft (retainFailedOutgoing, note 'unsure'); only a LOST connection (outcomeUnknown) is drawn here as a bubble with the note.
    if (!(err as { outcomeUnknown?: boolean } | null)?.outcomeUnknown) { dropRow(); console.error('antigravity send invoke rejected:', err); return { status: 'failed', result: undefined, sendId }; }
    // WHY settle, not drop + USER_PROMPT: the recorded line may already have replaced the row with the confirmed bubble; a fresh USER_PROMPT
    // (new sendId) could never match it and would draw a second, forever-pending copy. Settling turns a row that is still there into the
    // pending bubble and does nothing when the line already took it; SEND_NOTE then marks whichever bubble this send owns.
    o.dispatch({ type: 'QUEUED_MESSAGE_SETTLED', sessionId: o.sessionId, queueId, sendId, content: o.content, timestamp: Date.now(), attachments: o.paths });
    o.dispatch({ type: 'SEND_NOTE', sessionId: o.sessionId, sendId, note: 'unsure' });
    if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent(SEND_CHECK_EVENT));
    return { status: 'unsure', sendId };
  }
  if (!result || result.status === 'failed') { dropRow(); return { status: 'failed', result, sendId }; }
  if (result.status === 'queued' && result.duplicate) { dropRow(); return { status: 'sent', sendId }; }
  // WHY settle, not drop: dropping on the answer left NO bubble if the recorded line had not been drawn yet (batched, or a slow remote screen).
  // If the line already took the row this is a no-op; if not, the row becomes the pending bubble and the line confirms it when it arrives.
  o.dispatch({ type: 'QUEUED_MESSAGE_SETTLED', sessionId: o.sessionId, queueId, sendId, content: o.content, timestamp: Date.now(), attachments: o.paths });
  o.dispatch({ type: 'SEND_NOTE', sessionId: o.sessionId, sendId, note: null, accepted: true });
  return { status: 'sent', sendId };
}

/**
 * The instant native send (phone, idle conversation): the bubble goes up first, then the computer answers.
 *   sent   -> the bubble stays (pending until the transcript echoes it);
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
        assertNativeChannel(o.provider);
        result = await sendNativeMessage(o.sessionId, o.ptyText, o.paths, sendId);
      } catch (err) {
        if ((err as { outcomeUnknown?: boolean } | null)?.outcomeUnknown) throw err;
        console.error('native send invoke rejected:', err);
      }
      if (!result || result.status === 'failed') { outcome = { status: 'failed', result, sendId }; return { undo: { kind: 'refused' } }; }
      if (result.status === 'queued') { outcome = { status: 'queued', sendId }; return { undo: { kind: 'redirected' } }; }
      o.dispatch({ type: 'SEND_NOTE', sessionId: o.sessionId, sendId, note: null, accepted: true });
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

export function retainFailedOutgoing(o: OutgoingSend, out: Extract<NativeOutcome, { status: 'failed' }>, transport?: 'queue'): void {
  // WHY a recoverable note: never overwrite a newer draft or silently discard the earlier text/files.
  o.dispatch({ type: 'UNSENT_RETAINED', sessionId: o.sessionId, content: o.content, timestamp: Date.now(), attachments: o.paths,
    sendId: out.sendId, note: out.result ? 'not-sent' : 'unsure', ...(transport ? { sendTransport: transport } : {}) });
  if (out.result) noteSendFailed(o.sessionId);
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
 * Settle the saved Claude Code sends whose answer never came: ask the conversation's
 * queue whether it ever accepted each one. Accepted: forget it. Not accepted, or the queue can no longer tell: its words go
 * back into that conversation's empty message box and it is forgotten; if the box is not empty (or not on screen) it waits for
 * the next check. A conversation that no longer exists is forgotten. No answer at all (no connection): nothing changes.
 * Never sends anything. Runs on a reconnect, at start and after a successful send; one run at a time.
 */
export function settleSavedQueueSends(onlySessionId?: string): Promise<void> {
  if (settling) return settling;
  settling = (async () => {
    await settleUnconfirmedNativeSends(onlySessionId);
    const queue = (window.claude?.session as { queue?: { action?: (s: string, a: unknown) => Promise<any> } } | undefined)?.queue;
    if (typeof queue?.action !== 'function') return;
    for (const { sessionId, request } of allUnconfirmedSends()) {
      if (!request) continue;
      if (onlySessionId && sessionId !== onlySessionId) continue;
      if (sendsOnTheirWay.has(request.payload.sendId)) continue;
      let reply: any;
      try { reply = await queue.action(sessionId, { kind: 'lookup', queueId: request.queueId, sendId: request.payload.sendId }); }
      catch { continue; } // no answer: ask again next time
      if (reply?.status === 'lookup' && reply.found && reply.identity?.sendEpoch === request.payload.sendEpoch) {
        messageArrived(request.payload.sendId);
        continue;
      }
      // WHY keep on any other answer: 'unavailable' is also what a conversation whose queue the computer has
      // not set up again yet says, and a computer older than `lookup` answers 'rejected'. Neither says whether the words arrived,
      // so the saved send stays — the same words sent again still reuse its id, which is what stops a double delivery.
      if (reply?.status !== 'lookup') continue;
      const sure = reply?.status === 'lookup' && reply.identity?.sendEpoch === request.payload.sendEpoch;
      const detail: { sessionId: string; text: string; paths: string[]; restored?: boolean } = { sessionId, text: request.payload.originalText, paths: [...request.payload.attachments] };
      window.dispatchEvent(new CustomEvent(RESTORE_UNSENT_EVENT, { detail: Object.assign(detail, { sendId: request.payload.sendId }) }));
      if (!detail.restored) continue; // the box is busy or not on screen: kept for the next check, never lost
      forgetUnconfirmedSend(request.payload.sendId);
      // In THAT chat's strip (the loop knows which one it was for), not a toast over whichever chat is on screen.
      raiseNotice(tabShowing(sessionId), 'warn', 'send-restored', sure ? LOST_SEND_NOTICE : MESSAGE_UNSURE_BACK_IN_BOX, { leave: 'resolved' });
    }
  })().finally(() => { settling = null; });
  return settling;
}

async function settleUnconfirmedNativeSends(onlySessionId?: string): Promise<void> {
  const ask = (window.claude?.session as { sendOutcomes?: (s: string, i: string[]) => Promise<{ outcomes?: Record<string, string> } | undefined> } | undefined)?.sendOutcomes;
  const open: UnconfirmedSend[] = allUnconfirmedSends().filter((r) => !r.request && (!onlySessionId || r.sessionId === onlySessionId) && !sendsOnTheirWay.has(r.sendId));
  if (!ask || !open.length) return;
  for (const r of open) {
    let outcome: string | undefined;
    try { outcome = (await ask(r.sessionId, [r.sendId]))?.outcomes?.[r.sendId]; } catch { continue; } // benign: no answer, ask again next time
    if (outcome === 'received') messageArrived(r.sendId);
  }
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
  forgetUnconfirmedSend(args.sendId); // the same words typed again are a new message
  const { ptyText, paths } = splitSentContent(args.content, args.attachments);
  // WHY before the dispatch: nothing the person typed or attached may vanish without a trace; the composer keeps it unless it already holds a draft.
  if (typeof window !== 'undefined' && (ptyText.trim() || paths.length)) {
    window.dispatchEvent(new CustomEvent(RESTORE_UNSENT_EVENT, { detail: { sessionId: args.sessionId, text: ptyText, paths } }));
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
  provider: SessionProvider | undefined;
  content: string;
  attachments: readonly string[] | undefined;
  dispatch: (action: ChatAction) => void;
  onToast?: (message: string) => void;
}): void {
  const notify = args.onToast ?? announce;
  if (window.claude.session.canSend?.() === false) { notify('Not connected — the original message is still here.'); return; }
  const { ptyText, paths } = splitSentContent(args.content, args.attachments);
  const base: OutgoingSend = { sessionId: args.sessionId, provider: args.provider, ptyText, content: args.content, paths, dispatch: args.dispatch, replaceSendId: args.sendId,
    // WHY the SAME id for a chat another device runs: that device may have the message although this one never heard so, and takes each id once
    ...(isWatchedChat(args.sessionId) ? { sendId: args.sendId } : {}) };
  if (sendsThroughNativeChannel(args.provider)) {
    const key = JSON.stringify([args.sessionId, args.sendId]);
    if (pendingRetries.has(key)) return;
    pendingRetries.add(key);
    void sendToNative(base)
      .then(out => {
        if (out.status !== 'failed') return;
        // WHY retained for Antigravity: its retry takes the old bubble down first, so a refusal must leave the words somewhere (a not-sent bubble with Discard / Send again).
        if (args.provider === 'antigravity') retainFailedOutgoing(base, out);
        reportSendFailure(args.sessionId, out.result, notify);
      })
      .finally(() => { pendingRetries.delete(key); });
  } else if (isClaudeCode(args.provider)) {
    args.dispatch({ type: 'SEND_DISCARD', sessionId: args.sessionId, sendId: args.sendId });
    sendToClaudeCode(base);
  }
  // WHY nothing for a shell: it has no chat sends to repeat (never type them into the user's shell).
}

// ---------------------------------------------------------------- Destin, watching deck W-13, 2026-12-07: full parity
export { LATE_DELIVERED_EVENT };
// The late answer IS the computer saying it took the message (mesh-remote-chats.ts onLate reads it first). WHY nothing is asked again: on the slow link that made it late, a question can be refused as too old.
if (typeof window !== 'undefined') {
  onLateDelivered((sessionId, sendIds) => {
    clearNotSent(sessionId);
    window.dispatchEvent(new CustomEvent(SEND_CHECK_EVENT));
    for (const id of sendIds) messageArrived(id);
  });
}
