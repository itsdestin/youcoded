// The shared sentences for "can't be done", "didn't go through" and "can't tell if it did".
// One meaning, one sentence, in approved wording; a second sentence only when it
// changes what the person does. Technical text goes to the console, never on screen.

import { formatFileSize } from '../../shared/remote-file-limits';
/** The shape for every "it may or may not have gone through". */
const cantTell = (subject: string, advice: string): string => `Can't tell if ${subject}. ${advice}`;

/** Known not to have happened. */
const didntGoThrough = (what: string, advice: string): string => `${what} didn't go through. ${advice}`;

// ---- Sending a message ----
const CHECK_BEFORE_RESEND = 'Check the chat before sending it again.';
/** Every unsent-or-maybe-sent message. */
export const MESSAGE_UNSURE = cantTell('your message was sent', CHECK_BEFORE_RESEND);
/** The same, with the words put back in the box. */
export const MESSAGE_UNSURE_BACK_IN_BOX = `${cantTell('your message was sent', "It's back in the box.")} ${CHECK_BEFORE_RESEND}`;
/** Known not sent; words still in the box. */
export const MESSAGE_NOT_SENT = "Your message wasn't sent. It's still in the box.";
/** Known not sent; words came back into the box. */
export const MESSAGE_NOT_SENT_BACK_IN_BOX = "Your message wasn't sent. It's back in the box.";

// ---- /compact, /clear, /model ----
/** Every unconfirmed command, naming it. */
export const commandUnsure = (command: string): string => cantTell(`${command} went through`, 'Check the chat before trying again.');
/** Refused outright: nothing happened. */
export const commandRefused = (command: string): string => didntGoThrough(command, 'Try again.');

/** A queued message action the computer did not confirm. */
export const QUEUE_ACTION_UNSURE = cantTell('that change to your queued message went through', 'Check the chat before trying again.');
/** Edit on a queued message with no answer. Not "still waiting": if only the answer was lost, the words are already in the box. */
export const QUEUE_EDIT_UNSURE = cantTell('your queued message moved to the box', 'Check the box and the waiting list before sending.');
export const QUEUE_EDIT_DONE = 'Your queued message is in the box.';

// ---- Stop ----
const STOP_AGAIN = 'If Claude is still working, press Stop again.';
/** Every unconfirmed Stop. */
export const STOP_UNSURE = cantTell('Stop went through', STOP_AGAIN);
export const STOP_REFUSED = didntGoThrough('Stop', 'Press it again.');
/** Try again / Keep going refused by the computer. */
export const CONTINUE_REFUSED = didntGoThrough('That', 'Try again in a moment.');
/** A press that must not wait for the connection to come back. */
export const NOT_CONNECTED = 'Not connected — try again when you reconnect.';
/** Offline changes what you do: reconnect first. */
export const STOP_OFFLINE = "Stop wasn't sent: you're offline. Press it again once you reconnect.";

// ---- Phone: permission mode, closing a chat, switching model ----
export const MODE_UNCHANGED = "The permission mode didn't change. Try again.";
export const MODE_NOT_RUNNING = "This session isn't running, so the mode can't be changed. Send a message to start it again.";
export const closeUnconfirmed = (label: string): string => `Couldn't close ${label} on your computer, so it's back in the list.`;
export const modelSwitchFailed = (model: string): string => `Couldn't switch to ${model}.`;
export const modelSwitchFailedAgain = (model: string): string => `Couldn't switch to ${model} again.`;

// ---- Can't be done here or now ----
export const commandNotInNativeChat = (command: string): string => `${command} only works in Claude Code chats.`;
export const commandNeedsEmptyBox = (command: string): string => `Send or clear your message first, then choose ${command}.`;
export const SKILL_CANT_START = "That skill can't be started from here in this chat yet.";
const WAIT_OR_STOP = 'Stop the current reply (or wait for it to finish) and try again.';
/** `doing` is "summarize", "clear" or "start a skill". */
export const busyWith = (doing: string): string => `Can't ${doing} while your assistant is still working. ${WAIT_OR_STOP}`;
/** "This session isn't running, so there's nothing to summarize." */
export const notRunning = (nothingTo: string): string => `This session isn't running, so there's nothing to ${nothingTo}.`;
export const NOTHING_TO_COMPACT = 'Nothing to summarize yet — there needs to be at least a couple of exchanges before there’s anything to summarize.';
/** The too-long card's Summarise, with everything already kept. Claims no cause: the message or the model's own
 *  instructions can each be what does not fit. */
export const NOTHING_OLDER_TO_SUMMARISE = 'There’s nothing older left to summarise. Send a shorter message, or pick a model with more room.';
/** /skill while messages sit held after a failed reply. */
export const MESSAGES_WAITING = 'Your earlier messages are still waiting to be sent. Send or remove them, then start the skill again.';
export const NOT_AN_INSTALLED_SKILL = "That isn't an installed skill, or it only works in Claude Code chats. Browse the marketplace to install skills.";

/** A built-in that the download has not brought yet. */
export const builtInDownloading = (skill: string): string => `/${skill} comes with YouCoded but hasn’t downloaded yet. Try again in a moment.`;

// ---- /compact or /clear failed after it ran (the in-chat card) ----
/** A recognised reason gets its own sentence; else the plain line with the reason under Details. */
const COMPACT_SUMMARY_FAILED = 'The model couldn’t write a usable summary, so the conversation was left intact. Try again later.';
const COMPACT_INTERRUPTED = 'Summarizing stopped. The conversation was left as it was.';
/** Not "connection lost": the computer may just have been too slow. */
const CLEAR_UNANSWERED = "Your computer didn't answer, so this conversation may or may not have been cleared.";
export const controlFailureWords = (op: 'compact' | 'clear', why?: 'summary-failed' | 'interrupted' | 'unanswered'): string =>
  why === 'unanswered' ? CLEAR_UNANSWERED :
  why === 'summary-failed' ? COMPACT_SUMMARY_FAILED : why === 'interrupted' ? COMPACT_INTERRUPTED : `Couldn't ${op === 'compact' ? 'summarize' : op} this conversation.`;

// ---- A skill that could not run ----
export const SKILL_UNREADABLE = "That skill is installed, but its instructions couldn't be read. Reinstalling it from the marketplace usually fixes this.";
export const skillFailed = (skill: string): string => `Couldn't run /${skill}.`;
/** One of the person's own command files that would not open. */
export const commandUnreadable = (name: string, file: string, why?: string): string => `Couldn't run /${name}: ${file} couldn't be read${why ? ` (${why})` : ''}.`;
/** Two skills with one name: the detail says what to do. */
export const skillAmbiguous = (skill: string, detail: string): string => `Couldn't run /${skill}: ${detail}`;

// ---- What can't start in this chat (drawer and skills list) ----
/** Greyed skill: a chat without Claude Code starts skills only by name. */
export const SKILL_NOT_HERE_NATIVE = 'Only works in Claude Code chats.';
/** A skill whose instructions can't be opened. */
export const SKILL_UNREADABLE_MARK = "Its instructions can't be read. Reinstall it from the marketplace.";
/** Two installed skills share a name. */
export const skillWhichOne = (skill: string): string => `Two skills are called /${skill}. Which one did you mean?`;

// ---- Sentences raised elsewhere ----
/** The chat refused the message: nothing was sent. */
export const CHAT_COULDNT_TAKE_MESSAGE = "This chat couldn't take your message. Your message wasn't sent.";
/** Refused for a stated reason: held back, the words stay. The keys ARE those reasons. */
/** A Claude Code chat whose assistant is not up yet. */
export const STILL_STARTING = 'This chat is still starting. Try again in a moment.';
export const STARTUP_QUESTION = (heading: string): string =>
  `Claude Code is asking something${heading ? `: “${heading}”` : ''}. YouCoded can’t show these options here.`;
export const STARTUP_SLOW = 'Something may be wrong. The terminal may show what it is waiting on.';
export const STARTUP_OFFLINE = 'No internet connection.';

export const SEND_HELD_BACK = {
  compacting: 'The conversation is being summarized. Wait for it to finish, then send your message.',
  'queue-full': 'Send queue is full (10 messages waiting). Wait for the current turn to finish.',
  changed: 'This conversation changed while your message was being prepared. Your message is still here.',
  stopped: 'Stopped before your message was sent. Your message is still here.',
  initializing: 'This conversation is not ready to send yet. Your message is still here.',
  starting: 'Starting up — the model is still loading, and ten messages are already waiting.',
  'not-live': 'This session is no longer running. Start or resume it to send messages.',
  // Destin, watching deck W-13, 2026-12-07: full parity. The device running a chat this one only watches could not be reached: nothing was sent and the words stay. (Wording is a placeholder until the watching notices deck settles it.)
  'too-big': 'That message is too long to send to the other device. Shorten it, or send it in parts. Your message is still here.',
  'not-allowed': 'A file or @file in your message is not one the other device can take. Your message is still here.',
  'send-id-reused': 'That message could not be sent safely. Copy your words, then send them again.',
  'not-reachable': 'The device running this chat is not reachable right now. Your message is still here.',
  'picture-too-large': `A picture is too large to send. ${MESSAGE_NOT_SENT}`,
  'picture-unreadable': `A picture couldn't be read. ${MESSAGE_NOT_SENT}`,
  'pictures-too-large': `These pictures are too large to send together. ${MESSAGE_NOT_SENT}`,
  refused: CHAT_COULDNT_TAKE_MESSAGE,
  'update-needed': 'Update YouCoded to keep using this chat.',
  'card-waiting': 'Antigravity is waiting for your answer on a card. Answer it first, then send your message.',
  'signed-out': `Antigravity says you are not signed in. ${MESSAGE_NOT_SENT}`,
} as const;
/** The queue's reasons for refusing a send (QueueRefusalReason). */
// Not MESSAGE_NOT_SENT: the words may be back in the box or kept as a message, so neither is claimed.
export const QUEUE_REFUSED: Partial<Record<string, string>> = {
  'too-many-files': "Too many files at once (32 at most). Your message wasn't sent.",
  'file-too-large': "A file is too large to send (32 MB at most). Your message wasn't sent.",
  'file-unreadable': "A file couldn't be read. Your message wasn't sent.",
};
/** Cancel or Send now pressed on a queued message that had already left the queue. */
export const QUEUE_TOO_LATE = { cancel: 'Already sending — too late to cancel.', send: 'Already sending.' } as const;

/** A message sent while the chat is being moved to another device: nothing was sent, the words stay. `to` = the device's name when known. WHY here: Claude Code chats and assistant chats say the same sentence. */
export const movingSentence = (to?: string | null): string => `Moving this chat to ${to || 'another device'}. Your message is still here. Try again in a moment.`;
/** Names the picture to remove. A replacer function, so `$` in a file name is literal. */
export const aboutPicture = (words: string, file: string): string => words.replace(/^A picture/, () => file);
export const attachmentGone = (file: string): string => `Your message wasn't sent: "${file}" is no longer there.`;
/** Claude Code's queue not ready (retryable): nothing was sent. */
export const CHAT_NOT_ANSWERING = "Claude Code isn't answering in this chat yet. Your message wasn't sent.";
/** An old tab of a chat that moved to another device, whose new tab never appeared: it can't take messages, and the notice offers to open the chat where it runs now. */
export const CHAT_MOVED_AWAY = "This chat moved to another device, so it can't take messages here.";
/** This device cannot do a live handoff. */
export const LIVE_HANDOFF_UNAVAILABLE = 'Live handoff is available from a computer or a remote connection to one.';
/** An Antigravity chat from another device cannot be taken over. */
export const AGY_HANDOFF_UNAVAILABLE = "A conversation with Antigravity can't be taken over from another device yet.";
export const HANDOFF_TAKEOVER_FAILED = "Couldn't take over from your other computer. Close the conversation there, then try again.";
/** A command ran without its attachments, which stay in the message box. */
export const attachmentsLeftOut = (command: string): string => `Attachments were left out of ${command}. They're still attached.`;
/** /copy with nothing to copy. */
export const NO_REPLY_TO_COPY = "There's no reply to copy yet.";
/** YouCoded's engine: the chat's model takes no tools. */
export const NO_TOOLS_NOTICE = "This model can chat, but it can't work with files or run things.";

/** The approved "no room" sentence. `device`: the computer lacking the room, when it is not the one reading this (that form is DRAFT). */
export const noRoomWords = (free?: number, device = 'this device'): string =>
  (free === undefined || !Number.isFinite(free) ? 'Not enough room.' : `Not enough room. ${formatFileSize(free)} free on ${device}.`);
