import { useEffect, useRef, useState } from 'react';
import { Button } from './ui';
import { getVisibleScreenText } from '../hooks/terminal-registry';
import { type PromptButton } from '../../shared/ink-select-parser';
import { keptCardButtons } from '../parser/kept-card-binding';
import { useOnScreen } from '../state/on-screen-context';
import { useIsWatchedChat } from '../state/watch-state';

// --- Kept-card actions (a hook socket died, Claude Code's menu may be live) ---
//
// Re-read the terminal: if the menu is up and every row has a number, offer those rows as buttons
// that type it; else offer Dismiss. A click never resolves the card (nothing confirms it landed).
// The menu must match THIS card's call (kept-card-binding.ts), re-checked on click.
const REBIND_POLL_MS = 2000;
const REBIND_REARM_MS = 2000;

export function ExpiredApprovalActions({ sessionId, toolName, input, cwd, onDismiss }: {
  sessionId?: string;
  toolName: string;
  input: Record<string, unknown> | undefined;
  /** Session folder; Claude Code prints paths relative to it. */
  cwd?: string;
  onDismiss: () => void;
}) {
  const onScreen = useOnScreen();
  // A chat another device runs: its terminal menu is on THAT device, so this device reads none and types nothing; the card says where to answer and keeps Dismiss.
  const watched = useIsWatchedChat(sessionId);
  const [buttons, setButtons] = useState<PromptButton[] | null>(null);
  const [clicked, setClicked] = useState(false);
  const [changed, setChanged] = useState(false);
  const inputRef = useRef(input);
  inputRef.current = input;
  const rearm = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    // Kept cards stay mounted in hidden chats: don't poll unseen, reread on return.
    if (!sessionId || !onScreen || watched) return;
    const read = () => {
      const screen = getVisibleScreenText(sessionId);
      setButtons(keptCardButtons(screen, toolName, inputRef.current, cwd));
    };
    read();
    const poll = setInterval(read, REBIND_POLL_MS);
    return () => clearInterval(poll);
  }, [sessionId, toolName, cwd, onScreen, watched]);
  useEffect(() => () => { if (rearm.current) clearTimeout(rearm.current); }, []);

  const press = (b: PromptButton) => {
    if (!sessionId || clicked) return;
    if (!sessionId || clicked || watched) return;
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
    <div className="px-3 py-2 border-t border-edge bg-inset/30 space-y-2 text-xs text-fg-dim">
      <p className="leading-relaxed">
        {watched ? 'This card\'s buttons stopped working. If Claude is still waiting, answer on the device running this chat, or dismiss this if you already did.' : 'This card\'s buttons stopped working, but Claude may still be waiting in terminal view.'}
        {watched ? '' : buttons ? ' These options come straight from that menu:' : ' Answer it there, or dismiss this if you already did.'}
      </p>
      {buttons && (
        <div className="flex flex-wrap gap-2">
          {buttons.map((b) => (
            <Button key={b.label} variant="secondary" size="sm" disabled={clicked} onClick={() => press(b)}>
              {b.label}
            </Button>
          ))}
        </div>
      )}
      {changed && (
        <p role="alert" className="text-3xs text-fg-muted leading-relaxed">
          The terminal&apos;s menu changed before that went through, so nothing was sent.
        </p>
      )}
      <Button variant="ghost" size="sm" onClick={onDismiss}>
        Dismiss — I answered in the terminal
      </Button>
    </div>
  );
}
