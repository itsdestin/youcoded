import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { InteractivePrompt } from '../state/chat-types';
import { LOGIN_TITLE, THEME_PICKER_TITLE, TRUST_PROMPT_TITLE } from '../../shared/ink-select-parser';
import { CheckIcon, ChevronIcon } from './Icons';
import { Button, Menu, MenuRadioItem } from './ui';
import { AskBox, AskBubble, AskButton, AskFoot, AskFrame } from './ask-card/AskCard';
import type { Glyph } from './ask-card/glyphs';
import { useNarrowViewport } from '../hooks/use-narrow-viewport';
import { useTheme } from '../state/theme-context';
import { isTypingTarget, isInteractiveTarget } from '../utils/is-typing-target';
import { useCardKeysLive } from '../state/card-keys-context';
import { usePopupOpen } from '../hooks/use-esc-close';
import { PROMPT_FAILURE_COPY, PROMPT_UNKNOWN_FAILURE, type PromptAnswerResult } from '../state/prompt-input';

// WHY: the first-run "Security notes" card ends in "Learn more: <url>"; a plain-text address can't be tapped on a phone.
// Only http(s) addresses become links, and they open through the same shell.openExternal every other link in the app uses.
function linkifyDescription(text: string): React.ReactNode {
  return text.split(/(https?:\/\/[^\s]+)/g).map((part, i) =>
    /^https?:\/\//.test(part)
      ? <a key={i} href={part} className="underline text-accent"
          onClick={(e) => { e.preventDefault(); void window.claude.shell.openExternal(part); }}>{part}</a>
      : part);
}

export type PromptCardButton = InteractivePrompt['buttons'][number];

interface Props {
  prompt: InteractivePrompt;
  sessionId: string;
  /** Receives the whole button, not just its `input` — a button may carry a
   *  second `submitInput` write (see state/prompt-input.ts). May return the
   *  answer's outcome: a menu with no printed numbers is answered by verified
   *  navigation, which can refuse (the menu changed) — the card then says so
   *  instead of pretending it was answered. */
  onSelect: (button: PromptCardButton, label: string) => void | Promise<PromptAnswerResult>;
}

/** A sticky choice writes a preference into Claude Code's global config (e.g. "Don't ask me again" sets
 *  `resumeReturnDismissed`), so a mis-click follows the user into every session. These get a confirm step, as
 *  ToolCard does for a deny-listed "Always allow". */
function isSticky(label: string): boolean {
  // "Use this and all future MCP servers in this project" (CC 2.1.281) is the
  // same kind of choice: it turns on every MCP server the folder ever adds.
  return /don'?t ask (me )?again|never ask|stop asking|all future/i.test(label);
}

/**
 * The folder Claude Code's trust dialog names (up to 2.1.329 "Accessing workspace:" then the path on the next line; from
 * 2.1.353 the path alone, then "Files here can run code without asking"; ink-select-parser's extractDescription), or null when the card isn't that dialog or the text no longer has that shape — then the card falls
 * back to showing Claude Code's own words, so a reworded dialog is never summarised wrongly.
 */
export function trustSummary(prompt: InteractivePrompt): { name: string; path: string } | null {
  if (prompt.title !== TRUST_PROMPT_TITLE || prompt.buttons.length !== 2) return null;
  if (prompt.buttons.filter((b) => isExit(b.label)).length !== 1) return null;
  const text = prompt.description ?? '';
  const m = /Accessing workspace:\s*\n\s*(\S[^\n]*)((?:\n[^\s\n]+(?=\n|$))*)/.exec(text)
    // The newer dialog: the whole text must start with the path, so a sentence elsewhere cannot name a folder.
    ?? /^((?:\/|~\/|[A-Za-z]:\\|\\\\)[^\n]*)((?:\n[^\s\n]+(?=\n))*)\n+Files here can run code without asking\b/.exec(text);
  if (!m) return null;
  // Following lines are joined on: Claude Code wraps a long path at the window width (narrow on a phone). A line
  // with no space is more of the path; its own next sentence always has spaces.
  const path = (m[1].trimEnd() + m[2].replace(/\n/g, '')).trim();
  const name = path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path;
  return { name, path };
}

/** A choice that backs out of or ends the session rather than continuing. */
function isExit(label: string): boolean {
  return /^(no|don'?t|exit|quit|cancel|abort|decline|reject)\b/i.test(label.trim())
    || /\bexit\b/i.test(label);
}

/**
 * The option Claude Code itself highlights: the one it marks "(recommended)",
 * else the first. Exactly one button wears the accent so the card reads the way
 * the CLI menu does — three identically-blue buttons was a big part of why this
 * card felt unparsed next to the permission prompt.
 */
function defaultIndex(buttons: PromptCardButton[], cliDefault?: number): number {
  // A dialog read with its cursor (CC 2.1.281's startup dialogs) starts where
  // Claude Code's own cursor is — "No, exit" / "Continue without using this MCP
  // server" — so an Enter on the card can never do more than an Enter in the
  // terminal would.
  if (cliDefault !== undefined && cliDefault >= 0 && cliDefault < buttons.length) return cliDefault;
  const recommended = buttons.findIndex((b) => /\brecommended\b/i.test(b.label));
  return recommended >= 0 ? recommended : 0;
}

/** Claude Code's sign-in rows in plain words. A row it adds later keeps Claude Code's own. */
const SIGN_IN: Array<[RegExp, string, string]> = [
  [/^claude account with subscription\b/i, 'My Claude plan', 'Pro, Max, Team or Enterprise'],
  [/^anthropic console account\b/i, 'Pay as you go', 'Anthropic Console account'],
  [/^3rd-party platform\b/i, 'Another company', 'Bedrock, Foundry or Google'],
];
function rowWords(label: string): { name: string; about?: string } {
  const known = SIGN_IN.find(([is]) => is.test(label));
  if (known) return { name: known[1], about: known[2] };
  const [name, ...rest] = label.split(' · ');
  return { name, about: rest.join(' · ') || undefined };
}

const DARK = /^dark mode$/i;
const LIGHT = /^light mode$/i;

function ThemeSample({ dark }: { dark: boolean }) {
  return (
    <span className="ask-sample" data-dark={dark || undefined} aria-hidden="true">
      <span>❯ fix the header</span><span data-line="del">- Home</span><span data-line="add">+ Welcome back</span>
    </span>
  );
}

/**
 * The digit this button will actually type. `menuToButtons` sends a bare option
 * number for CC's numbered menus, so showing it isn't decoration — it IS the
 * keystroke, which is what makes the 1–9 shortcuts below honest rather than a
 * second, parallel mapping that could drift. null for the arrow-navigation
 * fallback (a menu whose options carried no number).
 */
function shortcutOf(button: PromptCardButton): string | null {
  return /^[1-9]$/.test(button.input) ? button.input : null;
}

/**
 * Parser-detected prompt card — Claude Code's own Ink select menus (folder
 * trust, Resume Session, theme/login pickers, usage-limit menu) surfaced as
 * chat UI.
 *
 * Affordances deliberately mirror the permission prompt in ToolCard, the app's
 * other "answer this now" control: roving Arrow Left/Right selection that moves
 * real DOM focus, Enter to activate, and a consequence-confirm on the one choice
 * that can't be taken back. Plus the CLI's own 1–9 number keys.
 */
export default React.memo(function PromptCard({ prompt, onSelect }: Props) {
  // The folder-trust card is a permission ask, so it is drawn like one (folder named, No then Yes). Only when the folder can be read from Claude Code's text; otherwise the plain card.
  const trust = useMemo(() => trustSummary(prompt), [prompt]);
  const buttons = useMemo(
    () => (trust ? [...prompt.buttons].sort((a, b) => Number(isExit(b.label)) - Number(isExit(a.label))) : prompt.buttons),
    [trust, prompt.buttons],
  );
  // On Claude Code's first-run theme picker, highlight the plain Dark/Light row matching the app's look rather
  // than wherever the cursor sits. Highlight only; nothing is sent until a press.
  const appIsDark = useTheme().activeTheme?.dark;
  const defIdx = useMemo(() => {
    if (prompt.title === THEME_PICKER_TITLE && typeof appIsDark === 'boolean') {
      const want = appIsDark ? DARK : LIGHT;
      const i = buttons.findIndex((b) => want.test(b.label.trim()));
      if (i >= 0) return i;
    }
    // Claude Code's default is an index into ITS order; the trust card may show another order, so find that button again.
    const cliDefault = prompt.buttons[defaultIndex(prompt.buttons, prompt.defaultIndex)];
    return Math.max(0, buttons.indexOf(cliDefault));
  }, [buttons, prompt.buttons, prompt.defaultIndex, prompt.title, appIsDark]);
  const narrow = useNarrowViewport();
  const [moreOpen, setMoreOpen] = useState(false);
  const [focusIdx, setFocusIdx] = useState(defIdx);
  // Index of a sticky button awaiting its second click, or -1.
  const [confirmIdx, setConfirmIdx] = useState(-1);
  const buttonsRef = useRef<(HTMLButtonElement | null)[]>([]);
  // A verified answer in flight (keys are being typed one at a time) and, if it
  // was refused, why. While sending, every button is disabled: a second click
  // would start a second, interleaved cursor walk.
  const [sending, setSending] = useState(false);
  // The guard itself is a ref, not the state: two activations in one frame
  // (a click and an Enter, or a double click) both run before React re-renders
  // with `sending` true, and each would start its own cursor walk.
  const sendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => () => { mounted.current = false; }, []);

  // Only what is drawn as a tile: the rarer colours are in a menu with arrows of its own.
  const tiles = useMemo(() => {
    const pair = [LIGHT, DARK].map((want) => buttons.findIndex((b) => want.test(b.label.trim())));
    return prompt.title === THEME_PICKER_TITLE && pair.every((i) => i >= 0) ? pair : null;
  }, [buttons, prompt.title]);

  const activate = useCallback(
    (index: number) => {
      const button = buttons[index];
      if (!button) return;
      if (isSticky(button.label) && confirmIdx !== index) {
        setConfirmIdx(index);
        return;
      }
      setConfirmIdx(-1);
      if (sendingRef.current) return;
      const outcome = onSelect(button, button.label);
      if (outcome && typeof (outcome as Promise<PromptAnswerResult>).then === 'function') {
        sendingRef.current = true;
        setSending(true);
        setError(null);
        // A rejection must still release the card, or every button stays dead.
        void (outcome as Promise<PromptAnswerResult>).then((r) => {
          sendingRef.current = false;
          if (!mounted.current) return;
          setSending(false);
          if (!r.ok) setError(PROMPT_FAILURE_COPY[r.reason]);
        }, () => {
          sendingRef.current = false;
          if (!mounted.current) return;
          setSending(false);
          setError(PROMPT_UNKNOWN_FAILURE);
        });
      }
    },
    [buttons, confirmIdx, onSelect],
  );

  // Keyboard: arrows rove, Enter activates, 1–9 pick directly. Window-level and
  // suspended once answered, matching ToolCard's permission row so the two
  // controls behave identically.
  const completed = prompt.completed;
  // A card in a hidden chat (every session's ChatView stays mounted) must not
  // answer keys meant for the chat on screen — see state/card-keys-context.ts.
  const keysLive = useCardKeysLive();
  const popupOpen = usePopupOpen();
  useEffect(() => {
    if (completed || !keysLive) return;
    const handler = (e: KeyboardEvent) => {
      // A key InputBar already acted on (it sends on a body-level Enter) is not
      // an answer to this card.
      if (e.defaultPrevented) return;
      if (isTypingTarget(e.target as Element)) return;
      // With a popup open its keys are its own: Enter or a digit must not answer the card behind it.
      if (popupOpen()) return;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        setConfirmIdx(-1);
        setFocusIdx((prev) => {
          const order = tiles ?? buttons.map((_b, i) => i);
          const at = order.indexOf(prev);
          const next = order[e.key === 'ArrowRight' ? (at + 1) % order.length : (Math.max(at, 0) - 1 + order.length) % order.length];
          buttonsRef.current[next]?.focus();
          return next;
        });
        return;
      }
      if (e.key === 'Enter') {
        // A focused button or link gets its own Enter, not the highlighted choice.
        if (isInteractiveTarget(e.target as Element)) return;
        e.preventDefault();
        activate(focusIdx);
        return;
      }
      if (/^[1-9]$/.test(e.key)) {
        const index = buttons.findIndex((b) => shortcutOf(b) === e.key);
        if (index < 0) return;
        e.preventDefault();
        setFocusIdx(index);
        activate(index);
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [completed, keysLive, buttons, tiles, focusIdx, activate, popupOpen]);

  if (completed) {
    return (
      <div className="flex justify-start px-4 py-0.5">
        <div className="max-w-[85%] rounded-2xl rounded-bl-sm bg-inset px-2 py-1">
          <div className="border border-edge rounded-lg px-3 py-2 flex items-center gap-1.5">
            <CheckIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" />
            <span className="text-fg-faint text-xs select-none">|</span>
            <span className="text-xs font-medium text-fg-2">{/[?:]$/.test(prompt.title) ? prompt.title : `${prompt.title}:`}</span>{/* No colon after a question ("Trust This Folder?:"). */}
            <span className="text-xs text-fg font-medium">{completed}</span>
          </div>
        </div>
      </div>
    );
  }

  const failed = error && <p role="alert" className="px-1.5 pt-2 text-xs leading-snug text-fg-2">{error}</p>;
  const reg = (index: number) => (el: HTMLButtonElement | null) => { buttonsRef.current[index] = el; };
  const pick = (index: number) => ({
    ref: reg(index), disabled: sending, onClick: () => activate(index),
    onMouseEnter: () => setFocusIdx(index), onFocus: () => setFocusIdx(index),
  });
  // data-prompt-id: a refused send's "Show card" scrolls here (utils/focus-chat-card.ts).
  const card = (body: React.ReactNode) => <AskBubble><div data-prompt-id={prompt.promptId}>{body}{failed}</div></AskBubble>;

  if (trust) {
    return card(
      <AskFrame icon="folder" title="Trust this folder?" why="Claude Code can read, change and run files here."
        aside={buttons.map((btn, index) => (
          <AskButton key={btn.label} inline tone={isExit(btn.label) ? 'no' : 'yes'} current={focusIdx === index} aria-label={btn.label} {...pick(index)}>
            {isExit(btn.label) ? 'No' : 'Yes'}
          </AskButton>
        ))}>
        <AskBox mono>{trust.path}</AskBox>
      </AskFrame>,
    );
  }

  const light = buttons.findIndex((b) => LIGHT.test(b.label.trim()));
  const dark = buttons.findIndex((b) => DARK.test(b.label.trim()));
  if (prompt.title === THEME_PICKER_TITLE && light >= 0 && dark >= 0) {
    const rarer = buttons.map((_b, i) => i).filter((i) => i !== light && i !== dark);
    const chosenRarer = rarer.includes(focusIdx) ? buttons[focusIdx].label : null;
    return card(
      <AskFrame icon="palette" title="Pick Claude Code's colors">
        <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Colors">
          {[light, dark].map((index) => (
            <button key={index} type="button" role="radio" aria-checked={focusIdx === index} className="ask-tile" data-on={focusIdx === index || undefined}
              ref={reg(index)} disabled={sending} onFocus={() => setFocusIdx(index)} onClick={() => setFocusIdx(index)}
              // Space picks; Enter takes it, as on the other cards.
              onKeyDown={(e) => { if (e.key === 'Enter' && !e.repeat) { e.preventDefault(); e.stopPropagation(); activate(index); } }}>
              <ThemeSample dark={index === dark} />
              <span className="flex items-center gap-2 px-1.5 py-1.5 text-sm font-medium text-fg"><span className="ask-dot" data-on={focusIdx === index || undefined} aria-hidden="true" />{index === dark ? 'Dark' : 'Light'}</span>
            </button>
          ))}
        </div>
        <div className="flex items-center justify-between gap-2 pt-2.5">
          {rarer.length > 0 ? (
            <Menu open={moreOpen} onOpenChange={setMoreOpen} label="More colors" className="ask-menu"
              trigger={<AskButton tone="quiet" inline menu aria-haspopup="menu" aria-expanded={moreOpen} disabled={sending} onClick={() => setMoreOpen((o) => !o)}>{chosenRarer ?? 'More'}</AskButton>}>
              {rarer.map((index) => <MenuRadioItem key={index} checked={focusIdx === index} onSelect={() => setFocusIdx(index)}>{buttons[index].label}</MenuRadioItem>)}
            </Menu>
          ) : <span />}
          <Button disabled={sending} onClick={() => activate(focusIdx)}>Continue</Button>
        </div>
      </AskFrame>,
    );
  }

  const signIn = prompt.title === LOGIN_TITLE;
  const icon: Glyph = signIn ? 'person' : 'question';
  const title = signIn ? 'How do you want to sign in?' : prompt.title;
  // The prompt's OWN body text, bounded by the parser to Claude Code's box, so transcript output cannot leak in.
  const why = prompt.description ? <span className="whitespace-pre-line break-words">{linkifyDescription(prompt.description)}</span> : undefined;

  // A plain yes-or-no menu gets the same two buttons as every other request.
  const yesNo = buttons.length === 2 && buttons.filter((b) => isExit(b.label)).length === 1 && !buttons.some((b) => isSticky(b.label));
  if (yesNo) {
    const order = isExit(buttons[0].label) ? [0, 1] : [1, 0];
    return card(
      <AskFrame icon={icon} title={title} why={why}>
        <AskFoot>
          {order.map((index) => (
            <AskButton key={index} tone={isExit(buttons[index].label) ? 'no' : 'yes'} current={focusIdx === index} className="ask-btn-wrap" {...pick(index)}>{buttons[index].label}</AskButton>
          ))}
        </AskFoot>
      </AskFrame>,
    );
  }

  if (signIn && !narrow && buttons.length <= 3) {
    return card(
      <AskFrame icon={icon} title={title} why={why}>
        <div className="flex gap-2">
          {buttons.map((btn, index) => {
            const { name, about } = rowWords(btn.label);
            return (
              <button key={btn.label} type="button" className="ask-tile ask-tile-words" data-current={focusIdx === index || undefined} {...pick(index)}>
                <span className="block text-sm leading-snug font-medium text-fg">{name}</span>
                {about && <span className="block pt-0.5 text-xs leading-snug text-fg-dim">{about}</span>}
              </button>
            );
          })}
        </div>
      </AskFrame>,
    );
  }

  return card(
    <AskFrame icon={icon} title={title} why={why}>
      <div className="ask-panel p-1">
        {buttons.map((btn, index) => {
          const { name, about } = signIn ? rowWords(btn.label) : { name: btn.label, about: undefined };
          const confirming = confirmIdx === index;
          const shortcut = shortcutOf(btn);
          return (
            <React.Fragment key={btn.label}>
              {index > 0 && <div className="tapered-rule" />}
              <button type="button" className="ask-option ask-option-middle" data-current={focusIdx === index || undefined} data-confirming={confirming || undefined} {...pick(index)}>
                {shortcut && !signIn && <span className="text-xs text-fg-muted tabular-nums" aria-hidden="true">{shortcut}</span>}
                <span className="min-w-0 flex-1">
                  <span className="block font-medium text-fg break-words">{confirming ? `Press again: ${name}` : name}</span>
                  {(confirming || about) && <span className="block text-xs leading-snug text-fg-dim">{confirming ? 'Claude Code remembers this for every future chat.' : about}</span>}
                </span>
                <ChevronIcon className="w-3.5 h-3.5 -rotate-90 shrink-0 text-fg-muted" />
              </button>
            </React.Fragment>
          );
        })}
      </div>
    </AskFrame>,
  );
});
