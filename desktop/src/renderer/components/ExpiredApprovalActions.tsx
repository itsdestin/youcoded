import { useEffect, useRef, useState } from 'react';
import { CloseButton } from './ui';
import { AskButton, AskFoot, AskFrame, type AskTone } from './ask-card/AskCard';
import { useAskQueuePlace } from './ask-card/queue-context';
import type { AskWords } from './tool-card/PermissionAsk';
import { getVisibleScreenText } from '../hooks/terminal-registry';
import { type PromptButton } from '../../shared/ink-select-parser';
import { keptCardButtons } from '../parser/kept-card-binding';
import { useOnScreen } from '../state/on-screen-context';
import { openTerminalView } from '../utils/open-terminal-view';
import { useIsWatchedChat } from '../state/watch-state';

// --- Kept-card actions (a hook socket died, Claude Code's menu may be live) ---
//
// Re-read the terminal: if the menu is up and every row has a number, offer those rows as buttons
// that type it; else send the person to the terminal. A click never resolves the card (nothing confirms it landed).
// The menu must match THIS card's call (kept-card-binding.ts), re-checked on click.
const REBIND_POLL_MS = 2000;
const REBIND_REARM_MS = 2000;

/** The same colours as the card Claude Code's menu stands in for. */
const toneOf = (label: string): AskTone => (/^no\b/i.test(label) ? 'no' : /^yes\W*$/i.test(label) ? 'yes' : /^yes\b/i.test(label) ? 'always' : 'quiet');

/** Claude Code's lasting Yes under the standard button's name, with what it covers said above. Any other wording
 *  keeps its own words: "Always" could promise more than it gives. */
function standardAlways(label: string): { name: string; covers: string } | null {
  if (/^yes,? and switch to accept edits\b/i.test(label)) return { name: 'Allow all edits', covers: 'changing, moving and deleting files until this chat ends' };
  const what = /^yes,? and (?:don['’]t ask again for|always allow) (.+?)(?: \(shift\+tab\))?$/i.exec(label)?.[1];
  return what ? { name: 'Always allow', covers: what } : null;
}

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

  const drawn = (buttons ?? []).map((b) => ({ b, tone: toneOf(b.label) }));
  // Two lasting choices need their own words to be told apart.
  const lasting = drawn.filter((d) => d.tone === 'always');
  const standard = lasting.length === 1 ? standardAlways(lasting[0].b.label) : null;
  const draw = ({ b, tone }: (typeof drawn)[number]) => (
    <AskButton key={b.label} tone={tone} className="ask-btn-wrap" disabled={clicked} onClick={() => press(b)}>{tone === 'always' && standard ? standard.name : b.label}</AskButton>
  );
  const isPair = ({ tone }: (typeof drawn)[number]) => tone === 'yes' || tone === 'no';
  return (
    <AskFrame icon={words.icon} title={words.title} danger={!!danger}
      aside={<>{place.count}<CloseButton size="icon-sm" label="Close this card" onClick={onDismiss} /></>}
      why={(
        <>
          {danger}{danger ? ' ' : ''}{words.why}{words.why ? ' ' : ''}
          {standard && `${standard.name} covers ${standard.covers}.`}
          {!buttons && (watched ? 'If Claude Code is still waiting, answer on the device running this chat.' : 'Claude Code is asking this in the terminal. Answer it there.')}
          {changed && <span role="alert" className="block pt-1">The terminal&apos;s menu changed before that went through, so nothing was sent.</span>}
        </>
      )}>
      {words.thing}
      {buttons
        // No before Yes, as on every other card.
        ? <AskFoot lead={drawn.filter((d) => !isPair(d)).map(draw)}>{drawn.filter(isPair).sort((m, n) => m.tone.localeCompare(n.tone)).map(draw)}</AskFoot>
        : sessionId && !watched && <div className="ask-foot"><AskButton tone="quiet" onClick={() => openTerminalView(sessionId)}>Open terminal view</AskButton></div>}
    </AskFrame>
  );
}
