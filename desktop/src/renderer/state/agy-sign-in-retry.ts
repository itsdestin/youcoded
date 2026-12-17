// agy-sign-in-retry.ts — an Antigravity chat that could not start or reopen, reported in a notice whose button runs it again.
//
// WHY: there is no empty screen to draw a card on when another chat is open, or when the Resume list started it. Not signed in gets
// "Sign in with Google": the same shared sign-in as every card, then the same start or resume again, so nothing is picked or typed twice.
//
// WHY the waiting list per sentence: the floating slot shows one notice for two identical sentences (floating-notices.ts), so the second
// failed chat would have been forgotten. One notice, one press, every chat it stands for.
import { getCapabilities } from '../platform';
import { agyNoticeText, type AgyErrorCopy } from '../utils/agy-error-copy';
import { closeNeedsYou, getFloatingNotices, showNeedsYou } from './floating-notices';
import { cancelSignIn, signInAndWait } from './provider-sign-in-store';

interface NoticeAction { label: string; onClick: () => void }
interface FailedChat {
  copy: AgyErrorCopy;
  /** Runs the same start or resume again. */
  retry: () => void;
  /** Called when the sign-in that carries this chat on begins (the person's own press): answers what to run if that sign-in works. WHY an
   *  answer and not something remembered: whatever the press stands for ends with its sign-in, however that one ends. */
  pressed?: () => () => void;
  /** A screen that shows its own failures (the Resume list): answers true when it showed this one. */
  onScreen?: (text: string, action?: NoticeAction) => boolean;
}
/** By key: the same conversation failing twice is one chat to reopen, not two. */
type FailedChats = Map<string, FailedChat>;

const notices = new Map<string, { id: number; chats: FailedChats }>();
/** The chats the open sign-in will carry on with, each with what to run; null = none is open from a notice. */
let signingIn: Map<string, { chat: FailedChat; run: () => void }> | null = null;
const carryOn = (key: string, chat: FailedChat) => { signingIn!.set(key, { chat, run: chat.pressed?.() ?? chat.retry }); };
let starts = 0;

const isShowing = (id: number) => getFloatingNotices().needsYou.some((n) => n.id === id);

function show(text: string, label: string | null, key: string, chat: FailedChat, press: (chats: FailedChats) => void, tone?: 'error'): void {
  if (chat.onScreen?.(text, label ? { label, onClick: () => press(new Map([[key, chat]])) } : undefined)) return;
  if (!label) { showNeedsYou({ message: text, tone }); return; }
  // WHY only while it is showing: a dismissed notice takes its chats with it; a later sign-in must not open something put away.
  let notice = notices.get(text);
  if (!notice || !isShowing(notice.id)) { notice = { id: 0, chats: new Map() }; notices.set(text, notice); }
  const here = notice;
  here.chats.set(key, chat);
  here.id = showNeedsYou({ message: text, tone, action: { label, onClick: () => { closeNeedsYou(here.id); notices.delete(text); press(here.chats); } } });
}

const runAll = (chats: FailedChats) => { for (const chat of chats.values()) chat.retry(); };

/** Report a start or resume that failed. `key` names the conversation when there is one. */
export function reportAgyFailure(chat: FailedChat, key = `start-${++starts}`): void {
  const { copy } = chat;
  // A phone or browser connected to the computer cannot finish the sign-in: the copy says where, and Try again stays.
  const canSignIn = copy.code === 'auth-required' && getCapabilities().openExternal;
  // A sign-in is open already: this chat waits for the same one.
  if (canSignIn && signingIn) { carryOn(key, chat); return; }
  show(agyNoticeText(copy), canSignIn ? 'Sign in with Google' : copy.canRetry ? 'Try again' : null, key, chat, canSignIn ? signInThenRun : runAll);
}

function signInThenRun(chats: FailedChats): void {
  const open = signingIn !== null;
  signingIn ??= new Map();
  for (const [key, chat] of chats) carryOn(key, chat);
  if (!open) void signIn(signingIn);
}

async function signIn(carried: NonNullable<typeof signingIn>): Promise<void> {
  const waiting = showNeedsYou({
    message: 'Browser opened, please continue to sign in.',
    action: { label: 'Cancel', onClick: () => { closeNeedsYou(waiting); cancelSignIn('antigravity'); } },
  });
  const end = await signInAndWait('antigravity');
  signingIn = null;
  closeNeedsYou(waiting);
  if (end.phase === 'signed-in') { for (const { run } of carried.values()) run(); return; }
  for (const [key, { chat }] of carried) {
    if (end.phase === 'offline') show('No internet connection. Connect, then try again.', 'Try again', key, chat, signInThenRun, 'error');
    else if (end.phase === 'failed') show(`Signing in failed. ${end.message}`, 'Try again', key, chat, signInThenRun, 'error');
    // Cancelled: back to where it was, so the person can start again without setting the chat up anew.
    else reportAgyFailure(chat, key);
  }
}
