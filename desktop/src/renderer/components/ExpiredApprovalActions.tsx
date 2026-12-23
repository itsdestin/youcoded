import { useEffect, useRef, useState } from 'react';
import { Button } from './ui';
import { AskFrame } from './ask-card/AskCard';
import { useAskQueuePlace } from './ask-card/queue-context';
import type { AskWords } from './tool-card/PermissionAsk';
import { getVisibleScreenText } from '../hooks/terminal-registry';
import { type PromptButton } from '../../shared/ink-select-parser';
import { keptCardButtons } from '../parser/kept-card-binding';
import { useOnScreen } from '../state/on-screen-context';
import { openTerminalView } from '../utils/open-terminal-view';

// --- Kept-card actions (a hook socket died, Claude Code's menu may be live) ---
//
// Re-read the terminal: if the menu is up and every row has a number, offer those rows as buttons
// that type it; else offer Dismiss. A click never resolves the card (nothing confirms it landed).
// The menu must match THIS card's call (kept-card-binding.ts), re-checked on click.
const REBIND_POLL_MS = 2000;
const REBIND_REARM_MS = 2000;

export function ExpiredApprovalActions({ sessionId, words, toolName, input, cwd, danger, onDismiss }: {
  words: AskWords;
  sessionId?: string;
  toolName: string;
  input: Record<string, unknown> | undefined;
  /** Session folder; Claude Code prints paths relative to it. */
  cwd?: string;
  /** What makes it a red card. */
  danger?: string;
  onDismiss: () => void;
}) {
  const onScreen = useOnScreen();
  const place = useAskQueuePlace();
  const [buttons, setButtons] = useState<PromptButton[] | null>(null);
  const [clicked, setClicked] = useState(false);
  const [changed, setChanged] = useState(false);
  const inputRef = useRef(input);
  inputRef.current = input;
  const rearm = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    // Kept cards stay mounted in hidden chats: don't poll unseen, reread on return.
    if (!sessionId || !onScreen) return;
    const read = () => {
      const screen = getVisibleScreenText(sessionId);
      setButtons(keptCardButtons(screen, toolName, inputRef.current, cwd));
    };
    read();
    const poll = setInterval(read, REBIND_POLL_MS);
    return () => clearInterval(poll);
  }, [sessionId, toolName, cwd, onScreen]);
  useEffect(() => () => { if (rearm.current) clearTimeout(rearm.current); }, []);

  const press = (b: PromptButton) => {
    if (!sessionId || clicked) return;
    // Re-read now: the button may be stale.
    const fresh = keptCardButtons(getVisibleScreenText(sessionId), toolName, inputRef.current, cwd);
    const same = fresh?.find((f) => f.label === b.label && f.input === b.input);
    setButtons(fresh);
    if (!same) { setChanged(true); return; }
    setChanged(false);
    setClicked(true);
    // Bare digit, never arrows + Enter (pty-input-gate.ts).
    window.claude.session.sendInput(sessionId, b.input);
    rearm.current = setTimeout(() => setClicked(false), REBIND_REARM_MS);
  };

  return (
    <AskFrame icon={words.icon} title={words.title} danger={!!danger} aside={place.count} why={(
      <>
        {danger}{danger ? ' ' : ''}{words.why}{words.why ? ' ' : ''}
        This card&apos;s buttons stopped working, but Claude may still be waiting in terminal view.
        {buttons ? ' These options come straight from that menu.' : ' Answer it there, or dismiss this if you already did.'}
        {changed && <span role="alert" className="block pt-1">The terminal&apos;s menu changed before that went through, so nothing was sent.</span>}
      </>
    )}>
      {words.thing}
      <div className="flex flex-wrap gap-2 pt-2.5">
        {buttons?.map((b) => (
          <Button key={b.label} variant="secondary" size="sm" disabled={clicked} onClick={() => press(b)}>{b.label}</Button>
        ))}
        {sessionId && <Button variant="secondary" size="sm" onClick={() => openTerminalView(sessionId)}>Open terminal view</Button>}
        <Button variant="ghost" size="sm" onClick={onDismiss}>I answered in the terminal</Button>
      </div>
    </AskFrame>
  );
}
