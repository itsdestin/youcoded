import { fingerSized } from '../device';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { InteractivePrompt } from '../state/chat-types';
import { THEME_PICKER_TITLE, TRUST_PROMPT_TITLE } from '../../shared/ink-select-parser';
import { CheckIcon } from './Icons';
import { FolderIcon } from './project-view/icons';
import { Button, ButtonVariant } from './ui/Button';
import { useTheme } from '../state/theme-context';
import { isTypingTarget } from '../utils/is-typing-target';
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
  /** Window-level Arrow/Enter/1–9 handling. Off for feeds that mount several
   *  cards at once (the buddy overlay), where a global listener per card would
   *  race. */
  keyboardShortcuts?: boolean;
}

/** A sticky choice: it writes a preference into Claude Code's global config
 *  rather than just answering this prompt, so a mis-click follows the user
 *  forever. "Don't ask me again" on the Resume Session menu sets
 *  `resumeReturnDismissed: true` in ~/.claude.json and the prompt then never
 *  appears again on ANY session (read out of CC 2.1.220's bundle, 2026-07-26).
 *  These get a confirm step — the same treatment ToolCard gives a deny-listed
 *  "Always allow". */
function isSticky(label: string): boolean {
  // "Use this and all future MCP servers in this project" (CC 2.1.281) is the
  // same kind of choice: it turns on every MCP server the folder ever adds.
  return /don'?t ask (me )?again|never ask|stop asking|all future/i.test(label);
}

/**
 * The folder Claude Code's trust dialog names ("Accessing workspace:" then the path on the next line, ink-select-parser's
 * extractDescription), or null when the card isn't that dialog or the text no longer has that shape — then the card falls
 * back to showing Claude Code's own words, so a reworded dialog is never summarised wrongly.
 */
export function trustSummary(prompt: InteractivePrompt): { name: string; path: string } | null {
  if (prompt.title !== TRUST_PROMPT_TITLE || prompt.buttons.length !== 2) return null;
  if (prompt.buttons.filter((b) => isExit(b.label)).length !== 1) return null;
  const m = /Accessing workspace:\s*\n\s*(\S[^\n]*)((?:\n[^\s\n]+(?=\n|$))*)/.exec(prompt.description ?? '');
  if (!m) return null;
  // WHY the lines after the first are joined on (Destin's iPhone, 2026-12-12): Claude Code breaks a path longer than
  // its window across lines, and a phone's window is 50 characters wide. The card showed only the first 50, so the
  // folder being judged was named wrongly. A following line with no space in it is more of the path; Claude Code's
  // own next sentence always has spaces. (A long path that itself contains a space still stops early at that line.)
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

function variantFor(label: string, index: number, defIdx: number): ButtonVariant {
  if (isSticky(label) || isExit(label)) return 'danger-outline';
  return index === defIdx ? 'primary' : 'secondary';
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
export default React.memo(function PromptCard({ prompt, onSelect, keyboardShortcuts = true }: Props) {
  // WHY (Destin, 2026-11-01 phone retest: "make this copy a bit prettier while making it take up less space … does this
  // styling match existing permission cards?"): the folder-trust card is a permission ask, so it is drawn like one —
  // a short summary of Claude Code's paragraph, the folder named, and green Yes first / red No like the permission row.
  // Only when the folder could be read from Claude Code's text; otherwise the card stays the plain one below.
  const trust = useMemo(() => trustSummary(prompt), [prompt]);
  const buttons = useMemo(
    () => (trust ? [...prompt.buttons].sort((a, b) => Number(isExit(a.label)) - Number(isExit(b.label))) : prompt.buttons),
    [trust, prompt.buttons],
  );
  // WHY (2026-11-01): on Claude Code's first-run theme picker the card starts on the plain "Dark mode" / "Light mode" row that matches the
  // app's own look, instead of wherever Claude Code's cursor happens to sit — the owner asked for the app theme as the sensible default.
  // Only a nudge to which button is highlighted; nothing is sent until the user presses one.
  const appIsDark = useTheme().activeTheme?.dark;
  const defIdx = useMemo(() => {
    if (prompt.title === THEME_PICKER_TITLE && typeof appIsDark === 'boolean') {
      const want = appIsDark ? /^dark mode$/i : /^light mode$/i;
      const i = buttons.findIndex((b) => want.test(b.label.trim()));
      if (i >= 0) return i;
    }
    // Claude Code's default is an index into ITS order; the trust card shows Yes first, so find that button again.
    const cliDefault = prompt.buttons[defaultIndex(prompt.buttons, prompt.defaultIndex)];
    return Math.max(0, buttons.indexOf(cliDefault));
  }, [buttons, prompt.buttons, prompt.defaultIndex, prompt.title, appIsDark]);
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
        // A rejection must still release the card (second review F1): a
        // thrown answer used to leave every button dead for good.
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
  const shortcutsOn = keyboardShortcuts && keysLive;
  const popupOpen = usePopupOpen();
  useEffect(() => {
    if (completed || !shortcutsOn) return;
    const handler = (e: KeyboardEvent) => {
      // A key InputBar already acted on (it sends on a body-level Enter) is not
      // an answer to this card.
      if (e.defaultPrevented) return;
      if (isTypingTarget(e.target as Element)) return;
      // WHY (Destin, approved in chat 2026-10-12): with a popup open, its keys are its own —
      // Enter on an empty spot in the popup answered this card behind it, and a digit could too.
      if (popupOpen()) return;
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        setConfirmIdx(-1);
        setFocusIdx((prev) => {
          const count = buttons.length;
          const next = e.key === 'ArrowRight' ? (prev + 1) % count : (prev - 1 + count) % count;
          buttonsRef.current[next]?.focus();
          return next;
        });
        return;
      }
      if (e.key === 'Enter') {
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
  }, [completed, shortcutsOn, buttons, focusIdx, activate, popupOpen]);

  if (completed) {
    return (
      <div className="flex justify-start px-4 py-0.5">
        <div className="max-w-[85%] rounded-2xl rounded-bl-sm bg-inset px-2 py-1">
          <div className="border border-edge rounded-lg px-3 py-2 flex items-center gap-1.5">
            <CheckIcon className="w-3.5 h-3.5 shrink-0 text-fg-dim" />
            <span className="text-fg-faint text-xs select-none">|</span>
            <span className="text-xs font-medium text-fg-2">{/[?:]$/.test(prompt.title) ? prompt.title : `${prompt.title}:`}</span>{/* WHY: "Trust This Folder?:" (2026-11-01 phone test) — no colon after a question */}
            <span className="text-xs text-fg font-medium">{completed}</span>
          </div>
        </div>
      </div>
    );
  }

  // Tracks focusIdx (the roving selection), NOT :focus-visible — same reasoning
  // as ToolCard's permission row: the arrow keys move real DOM focus, so leaving
  // ui/Button's focus ring on as well would stack two rings on one button.
  const ring = 'ring-2 ring-accent/50';

  if (trust) {
    const pad = fingerSized() ? 'py-2' : 'py-1';
    return (
      <div className="flex justify-start px-4 py-1">
        <div className="max-w-[85%] rounded-2xl rounded-bl-sm bg-inset px-2 py-1">
          <div className="border border-edge rounded-lg overflow-hidden" data-prompt-id={prompt.promptId}>
            <div className="flex items-center gap-1.5 px-3 py-2">
              <span className="shrink-0 text-fg-dim"><FolderIcon size={14} /></span>
              <span className="text-fg-faint text-xs select-none">|</span>
              <span className="text-xs font-medium text-fg-2">Trust this folder?</span>
            </div>
            <div className="px-3 py-2 border-t border-edge space-y-1">
              {/* The folder by name, its full path under it: the one fact the user is judging. */}
              <div className="min-w-0">
                <div className="text-xs font-medium text-fg break-words">{trust.name}</div>
                <div className="text-3xs text-fg-muted font-mono break-all">{trust.path}</div>
              </div>
              <p className="text-xs text-fg-dim leading-snug">Claude Code will be able to read, change and run files here. Only say yes to folders you know.</p>
            </div>
            {/* Same buttons as the permission row (ToolCard PermissionButtons): status green/red, not theme
                surfaces, and the same roving ring — so the two "answer this now" cards read as one family. */}
            <div className="flex flex-wrap items-center gap-2 px-3 py-2 border-t border-edge bg-inset/30">
              {buttons.map((btn, index) => (
                <button
                  key={btn.label}
                  ref={(el) => { buttonsRef.current[index] = el; }}
                  disabled={sending}
                  onClick={() => activate(index)}
                  onMouseEnter={() => setFocusIdx(index)}
                  className={`px-3 ${pad} text-xs font-medium rounded-lg transition-colors disabled:opacity-50 ${isExit(btn.label)
                    ? 'bg-red-400/60 hover:bg-red-400/80 text-red-100'
                    : 'bg-green-400/60 hover:bg-green-400/80 text-green-100'} ${focusIdx === index ? 'ring-2 ring-white/40' : ''}`}
                >
                  {btn.label}
                </button>
              ))}
            </div>
            {error && (
              <div role="alert" className="px-3 py-1.5 text-xs text-fg-dim leading-relaxed border-t border-edge">
                {error}
              </div>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex justify-start px-4 py-1">
      <div className="max-w-[85%] rounded-2xl rounded-bl-sm bg-inset px-2 py-1">
        {/* data-prompt-id: a refused send's "Show card" scrolls here
            (utils/focus-chat-card.ts). */}
        <div className="border border-edge rounded-lg overflow-hidden" data-prompt-id={prompt.promptId}>
          {/* Header — the prompt's title, as the parser resolved it */}
          <div className="flex items-center gap-1.5 px-3 py-2">
            <span className="text-fg-faint text-xs select-none">|</span>
            <span className="text-xs font-medium text-fg-2">{prompt.title}</span>
          </div>
          {/* Description — the prompt's OWN body text. The parser bounds it to
              CC's prompt box, so replayed transcript output can't leak in here */}
          {prompt.description && (
            <div className="px-3 py-1.5 text-xs text-fg-dim leading-relaxed border-t border-edge whitespace-pre-line break-words">
              {linkifyDescription(prompt.description)}
            </div>
          )}
          {/* Options wrap rather than overflow: these labels are CC's own
              sentences ("Resume full session as-is"), not Yes/No, and three of
              them don't fit one row on a phone. */}
          <div className="flex flex-wrap items-center gap-2 px-3 py-2 border-t border-edge bg-inset/30">
            {buttons.map((btn, index) => {
              const shortcut = shortcutOf(btn);
              const confirming = confirmIdx === index;
              const selected = focusIdx === index ? ring : '';
              return (
                <Button
                  key={btn.label}
                  ref={(el) => { buttonsRef.current[index] = el; }}
                  size="sm"
                  variant={confirming ? 'danger' : variantFor(btn.label, index, defIdx)}
                  // py-2 on Android for a touch-sized target, same as ToolCard's
                  // permission buttons (`pad`).
                  className={[fingerSized() ? 'py-2' : '', selected].filter(Boolean).join(' ')}
                  disabled={sending}
                  onClick={() => activate(index)}
                  onMouseEnter={() => setFocusIdx(index)}
                  title={confirming ? 'Sets a Claude Code preference for every future session' : undefined}
                >
                  {shortcut && (
                    <span className="text-3xs opacity-60 tabular-nums" aria-hidden>
                      {shortcut}
                    </span>
                  )}
                  {confirming ? 'Click again to confirm' : btn.label}
                </Button>
              );
            })}
          </div>
          {error && (
            <div role="alert" className="px-3 py-1.5 text-xs text-fg-dim leading-relaxed border-t border-edge">
              {error}
            </div>
          )}
        </div>
      </div>
    </div>
  );
});
