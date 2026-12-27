// "This chat is being opened on another computer": a computer that reads as on can take half a minute to answer, and a press must never look dead meanwhile.
// Every button for the chat reads it (useOpening); with no such button on screen a floating note says it instead. Stopping one tells the engine, so a late answer shows nothing.
import { useEffect, useSyncExternalStore } from 'react';
import { announce } from '../../utils/announce';
import { getFloatingNotices, showRoutineToast } from '../../state/floating-notices';

type Run = { stopped: boolean; done(): void };
const opening = new Map<string, Run>();
const buttons = new Map<string, number>();
const listeners = new Set<() => void>();
const changed = (): void => listeners.forEach((l) => l());
const subscribe = (l: () => void): (() => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
// the engine gives up on a silent computer well inside this
const NOTE_MS = 60_000;

/** Null when this chat is already being opened: the press is a repeat. */
export function beginOpening(chat: string, words = 'Resuming…'): Run | null {
  if (opening.has(chat)) return null;
  const noted = !buttons.get(chat);
  const run: Run = {
    stopped: false,
    done() {
      if (opening.get(chat) !== run) return;
      opening.delete(chat);
      if (noted && getFloatingNotices().routine?.message === words) showRoutineToast(null);
      changed();
    },
  };
  opening.set(chat, run);
  if (noted) announce(words, { durationMs: NOTE_MS });
  changed();
  return run;
}

/** The person closed what they pressed on. */
export function stopOpening(chat: string): void {
  const run = opening.get(chat);
  if (!run) return;
  run.stopped = true;
  run.done();
  void window.claude.mesh?.cancelOpenChat?.(chat).catch(() => undefined /* benign: a screen that may not open chats has nothing to call off */);
}

/** For a button that resumes `chat`: true while it is being opened. */
export function useOpening(chat: string): boolean {
  useEffect(() => {
    buttons.set(chat, (buttons.get(chat) ?? 0) + 1);
    return () => { buttons.set(chat, (buttons.get(chat) ?? 1) - 1); };
  }, [chat]);
  return useSyncExternalStore(subscribe, () => opening.has(chat));
}
