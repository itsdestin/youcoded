import { useEffect, useRef, useState } from 'react';
import { isAndroid } from '../platform';
import { clearChatNotice } from '../state/chat-notice-store';
import { useFirstMessagePending } from '../state/past-chat-reader';
import { raiseNotice } from '../state/raise-notice';
import { useUnreadableStartupDialog } from '../state/startup-dialog-store';
import { STARTUP_QUESTION, STARTUP_SLOW, STARTUP_OFFLINE } from '../utils/notice-words';
import { onBufferReady } from './terminal-registry';

/** Terminal SILENCE before the slow notice (a working start keeps drawing). A cold Node start on a slow phone can be
 *  silent for several seconds. */
export const START_SLOW_MS = 6000;
export const START_SLOW_ANDROID_MS = 15000;
const KEY = 'startup';

/**
 * A Claude Code chat starts quietly: nothing covers it. Only two things are worth saying, both in the strip above the
 * message box: a startup question the app cannot turn into a card, and a start that has gone silent.
 * `sessionId` is null when the chat on screen is not starting, or has a question card up (the card says it).
 */
export function useStartupNotice(sessionId: string | null, openTerminal: (sessionId: string) => void): void {
  const unreadable = useUnreadableStartupDialog(sessionId);
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    setSlow(false);
    if (!sessionId) return;
    let t: ReturnType<typeof setTimeout>;
    const restart = () => { clearTimeout(t); t = setTimeout(() => setSlow(true), isAndroid() ? START_SLOW_ANDROID_MS : START_SLOW_MS); };
    restart();
    // Terminal output restarts the clock and withdraws the notice.
    const unsub = onBufferReady((sid) => { if (sid === sessionId) { setSlow(false); restart(); } });
    return () => { clearTimeout(t); unsub(); };
  }, [sessionId]);

  // A start that hangs may simply have no internet; named only when the app's own check confirms it.
  const [offline, setOffline] = useState(false);
  useEffect(() => {
    setOffline(false);
    if (!slow) return;
    let alive = true;
    Promise.resolve(window.claude?.network?.check?.())
      .then((r: { online?: boolean } | undefined) => { if (alive) setOffline(r?.online === false); })
      .catch(() => { /* benign: a failed check proves nothing, so the general words stay */ });
    return () => { alive = false; };
  }, [slow]);

  // Sending puts a chat's notice away; a message sent now only waits, so the reason is still true and comes back.
  const waiting = useFirstMessagePending(sessionId ?? '');
  const open = useRef(openTerminal);
  open.current = openTerminal;
  const heading = unreadable?.heading;
  const asking = !!unreadable;
  useEffect(() => {
    if (!sessionId || (!asking && !slow)) return;
    raiseNotice(sessionId, 'warn', KEY, asking ? STARTUP_QUESTION(heading ?? '') : offline ? STARTUP_OFFLINE : STARTUP_SLOW, {
      leave: 'resolved',
      actions: [{ label: asking ? 'Answer in terminal view' : 'Check terminal view', primary: true, onClick: () => open.current(sessionId) }],
    });
    return () => clearChatNotice(sessionId, KEY);
  }, [sessionId, asking, heading, slow, offline, waiting]);
}
