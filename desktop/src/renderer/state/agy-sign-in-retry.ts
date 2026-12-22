// An Antigravity chat that could not start or reopen, reported in a notice that runs it again
// (there is no empty screen for a card). Not signed in: "Sign in with Google", then the same
// start. A list per sentence, since two identical sentences share one floating notice.
import { getCapabilities } from '../platform';
import { agyNoticeText, type AgyErrorCopy } from '../utils/agy-error-copy';
import { closeNeedsYou, getFloatingNotices, showNeedsYou } from './floating-notices';
import { cancelSignIn, signInAndWait } from './provider-sign-in-store';

interface NoticeAction { label: string; onClick: () => void }
interface FailedChat {
  copy: AgyErrorCopy;
  /** Runs the same start or resume again. */
  retry: () => void;
  /** Called on the person's sign-in press; returns what to run if it works. */
  pressed?: () => () => void;
  /** A screen that shows its own failures returns true. */
  onScreen?: (text: string, action?: NoticeAction) => boolean;
}
/** By key: the same conversation failing twice is one chat. */
type FailedChats = Map<string, FailedChat>;

const notices = new Map<string, { id: number; chats: FailedChats }>();
/** Chats the open sign-in will carry on with; null = none open. */
let signingIn: Map<string, { chat: FailedChat; run: () => void }> | null = null;
const carryOn = (key: string, chat: FailedChat) => { signingIn!.set(key, { chat, run: chat.pressed?.() ?? chat.retry }); };
let starts = 0;

const isShowing = (id: number) => getFloatingNotices().needsYou.some((n) => n.id === id);

function show(text: string, label: string | null, key: string, chat: FailedChat, press: (chats: FailedChats) => void, tone?: 'error'): void {
  if (chat.onScreen?.(text, label ? { label, onClick: () => press(new Map([[key, chat]])) } : undefined)) return;
  if (!label) { showNeedsYou({ message: text, tone }); return; }
  // Only while showing: a dismissed notice takes its chats with it.
  let notice = notices.get(text);
  if (!notice || !isShowing(notice.id)) { notice = { id: 0, chats: new Map() }; notices.set(text, notice); }
  const here = notice;
  here.chats.set(key, chat);
  here.id = showNeedsYou({ message: text, tone, action: { label, onClick: () => { closeNeedsYou(here.id); notices.delete(text); press(here.chats); } } });
}

const runAll = (chats: FailedChats) => { for (const chat of chats.values()) chat.retry(); };

/** `key` names the conversation when there is one. */
export function reportAgyFailure(chat: FailedChat, key = `start-${++starts}`): void {
  const { copy } = chat;
  // A phone or browser cannot finish the sign-in.
  const canSignIn = copy.code === 'auth-required' && getCapabilities().openExternal;
  // A sign-in is already open.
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
    // Cancelled: report again so it can be retried.
    else reportAgyFailure(chat, key);
  }
}
