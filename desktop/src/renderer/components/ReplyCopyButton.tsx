// The copy button on a finished reply: the reply's own words (and its plan), never tool output or reasoning.
import { useEffect, useRef, useState } from 'react';
import type { AssistantTurnSegment } from '../state/chat-types';
import { copyText } from './context-menu/clipboard';
import { MenuIcon } from './context-menu/menu-icons';
import { CheckIcon } from './Icons';
import { buttonClasses } from './ui/Button';
import { announceFailed } from '../utils/announce';
import { readAloud } from './read-aloud/instance';
import { speakableFromElement } from './read-aloud/speakable';

/** The reply as Markdown, the way the model wrote it. '' = nothing to copy (a reply of tool work only). */
export function replyText(segments: readonly AssistantTurnSegment[]): string {
  return segments
    // `apiError`: a notice Claude Code wrote itself, not a reply.
    .map((s) => (s.type === 'plan' || (s.type === 'text' && !s.apiError) ? s.content.trim() : ''))
    .filter(Boolean)
    .join('\n\n');
}

export function ReplyCopyButton({ segments, readable, afterCard }: { segments: readonly AssistantTurnSegment[]; readable: boolean; afterCard?: boolean }) {
  const [copied, setCopied] = useState(false);
  // Cleared on unmount, so a late timer never sets state on a gone row.
  const reset = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(reset.current), []);

  const copy = async () => {
    if (!(await copyText(replyText(segments)))) { announceFailed('copy'); return; }
    setCopied(true);
    clearTimeout(reset.current);
    reset.current = setTimeout(() => setCopied(false), 2000);
  };

  // Read aloud is a right-click choice, which a keyboard or screen reader cannot make on a reply.
  const read = (from: HTMLElement) => {
    const reply = from.closest<HTMLElement>('[data-read-key]');
    if (!reply) return;
    const key = reply.dataset.readKey!;
    if (readAloud().readingKey() === key) void readAloud().stop();
    else void readAloud().start(key, speakableFromElement(reply), reply.dataset.readSession ?? null);
  };

  const label = copied ? 'Copied' : 'Copy reply';
  return (
    // In the bubble's own corner padding, so it adds no height and covers no words. Hidden until the reply is
    // hovered (globals.css) or the button has keyboard focus; a touch screen, which cannot hover, shows it faintly (.touch-faint).
    <span
      // 'card': the bubble ends in a card, which a touch screen keeps the button off (globals.css).
      data-reply-copy={afterCard ? 'card' : ''}
      data-message-find-ignore
      data-no-read
      // The tick is never faint or hidden: it is the answer to the tap.
      className={`absolute bottom-1 right-1 flex ${copied ? '' : 'opacity-0 focus-within:opacity-100 touch-faint'}`}
    >
      {/* Shown only while the keyboard is on it: with a pointer, Read aloud stays in the right-click menu. */}
      {readable && (
        <span className="sr-only focus-within:not-sr-only focus-within:rounded-md focus-within:bg-inset">
          <button type="button" className={buttonClasses('ghost', 'icon-sm')} aria-label="Read aloud" onClick={(e) => read(e.currentTarget)}>
            <MenuIcon name="speak" className="w-3 h-3" />
          </button>
        </span>
      )}
      {/* Not <Button>: it builds a hover hint even with none to show, and this sits on every reply in the chat. */}
      <button type="button" className={buttonClasses('ghost', 'icon-sm')} aria-label={label} onClick={() => void copy()}>
        {copied ? <CheckIcon className="w-3 h-3" /> : <MenuIcon name="copy" className="w-3 h-3" />}
      </button>
    </span>
  );
}
