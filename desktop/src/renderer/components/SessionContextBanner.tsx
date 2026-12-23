import { FOCUS_RING } from './ui/Button';
import type { SessionContext } from '../state/chat-types';
import { wasTrimmed } from './session-context-facts';

// SessionContextBanner: the strip atop a session's timeline saying what the assistant started
// with (amber when something was left out); pressing it opens SessionContextPopup. Always shown,
// never dismissible: a missing line would look like a bug, and it is the only way into the popup.

interface Props {
  context: SessionContext;
  /** Opens SessionContextPopup. */
  onOpen: () => void;
}

function fullSummary(ctx: SessionContext): string {
  // Plain nouns (rules, skills, tools), not "context".
  const parts: string[] = [];
  if (ctx.projectInstructions) parts.push('this project’s rules');
  if (ctx.skills?.length) parts.push(`${ctx.skills.length} skill${ctx.skills.length === 1 ? '' : 's'}`);
  if (ctx.tools?.length) parts.push(`${ctx.tools.length} tool${ctx.tools.length === 1 ? '' : 's'}`);
  // Shown even with nothing extra: absence would be ambiguous.
  // Their own assistant is named: with tools switched off, "which one is this chat?" is the question.
  const started = ctx.assistantName ? `${ctx.assistantName} started` : 'Started';
  if (parts.length === 0) return `${started} with no extra instructions`;
  const last = parts.pop();
  return parts.length ? `${started} with ${parts.join(', ')} and ${last}` : `${started} with ${last}`;
}

export function SessionContextBanner({ context, onOpen }: Props) {
  const trimmed = wasTrimmed(context);

  // Dot-plus-text badge. Amber is the only sign something was left out. The whole row is the
  // button, so "Details" is a styled <span> (no nested interactive elements) lit by group-hover.
  return (
    <button
      type="button"
      onClick={onOpen}
      className={`group w-full flex items-center gap-2 px-3 py-2 rounded-lg border text-left cursor-pointer transition-colors ${FOCUS_RING} ${
        trimmed
          ? 'border-amber-700/40 bg-amber-700/10 text-fg-2 hover:bg-amber-700/15'
          : 'border-edge-dim bg-inset/50 text-fg-2 hover:bg-inset'
      }`}
    >
      <span className={`inline-block w-1.5 h-1.5 rounded-full shrink-0 ${trimmed ? 'bg-amber-700' : 'bg-green-400'}`} aria-hidden />
      <span className="text-xs leading-snug min-w-0 flex-1">
        {!trimmed ? fullSummary(context)
          // A local app's model list often sends no size: not knowing is not the same as small.
          : context.contextWindowTokens ? 'This model’s context window is small, so some rules and skills were left out'
          : 'YouCoded doesn’t know this model’s context window, so some rules and skills were left out'}
      </span>
      {/* aria-hidden so the row reads as one thing. */}
      <span aria-hidden className="shrink-0 px-2 text-2xs font-medium text-fg-2 transition-colors group-hover:text-fg">
        Details
      </span>
    </button>
  );
}