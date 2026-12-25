// A stopped card's words, from what the computer saw (shared/inbox-types.ts InboxStop). Nothing here guesses a cause.
import type { InboxStop } from '../../../shared/inbox-types';

/** A time today is just the time; another day says which. */
function atWords(at: number, now: number = Date.now()): string {
  const d = new Date(at);
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  return d.toDateString() === new Date(now).toDateString() ? time : `${d.toLocaleDateString([], { weekday: 'short' })} ${time}`;
}

export function stopTitle(stop: InboxStop): string {
  switch (stop.reason) {
    case 'offline': return 'The connection dropped';
    case 'limit': return stop.provider === 'claude' ? 'Your Claude plan reached its limit' : 'Your plan reached its limit';
    case 'cut-off': return stop.appClosed ? 'YouCoded closed while it was working' : 'It was cut off while working';
    case 'crashed': return 'This chat closed unexpectedly';
    case 'stuck': return 'This chat may be stuck';
    case 'error': return 'The last reply failed';
  }
}

export function stopWords(stop: InboxStop): string {
  if (stop.waits === 'mid-change') return 'It was cut off while changing something, so it waits for you.';
  if (stop.waits === 'tried-twice') return 'It tried twice to carry on by itself. Now it waits for you.';
  if (stop.waits === 'cancelled') return 'It will not carry on by itself.';
  if (stop.waits === 'unsent') return 'It could not carry on by itself. It waits for you.';
  switch (stop.reason) {
    case 'offline':
      if (stop.carry) return stop.carry.at ? 'The connection is back. It carries on by itself.' : 'It carries on by itself when the connection is back.';
      return 'Open the chat to carry on.';
    case 'limit':
      if (stop.carry) return 'It carries on by itself when your plan resets. There is nothing to do.';
      if (stop.waits === 'asking') return 'Claude Code is asking what to do. Choose in the chat.';
      return stop.action === 'arm' && stop.resetsAt ? `It resets at ${atWords(stop.resetsAt)}.` : 'Continue when you are ready.';
    case 'cut-off': return 'Its last reply did not finish.';
    case 'crashed': return 'Open it to start it again.';
    case 'stuck': return 'Nothing new has arrived for a while.';
    case 'error': return stop.detail ?? 'Open the chat to see why.';
  }
}

export function carriesWords(stop: InboxStop): string {
  return stop.carry?.at ? `Carries on at ${atWords(stop.carry.at)}` : 'Carries on when you’re online';
}

export function stopButton(stop: InboxStop): string {
  switch (stop.action) {
    case 'retry': return 'Try again';
    case 'continue': return 'Continue';
    case 'arm': return stop.resetsAt ? `Continue at ${atWords(stop.resetsAt)}` : 'Continue';
    case 'stop': return 'Stop it';
    case 'cancel': return 'Cancel';
    case 'open': return 'Open the chat';
  }
}
