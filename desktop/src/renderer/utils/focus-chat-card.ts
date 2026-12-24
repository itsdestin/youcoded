// Scroll a waiting card into view and flash it (a refused send's "Show card"). Only the VISIBLE chat is searched:
// hidden chats stay mounted and prompt-card ids can repeat across sessions.

// The same flash as the Specialists panel's jump (globals.css .specialist-jump-flash).
const ATTENTION_CLASS = 'specialist-jump-flash';
const ATTENTION_MS = 1600;

/** By tool id, or prompt id. */
export type CardRef = { toolUseId: string } | { promptId: string };

function selectorFor(ref: CardRef): string {
  return 'toolUseId' in ref
    ? `[data-tool-use-id="${CSS.escape(ref.toolUseId)}"]`
    : `[data-prompt-id="${CSS.escape(ref.promptId)}"]`;
}

/** False when the card is not in the visible chat (e.g. folded). */
export function focusChatCard(ref: CardRef): boolean {
  const visible = (selector: string) => Array.from(document.querySelectorAll<HTMLElement>(selector)).find((x) => x.offsetParent !== null);
  // Requests take turns: one still waiting behind another is reached by answering the one on show.
  const el = visible(selectorFor(ref)) ?? visible('[data-ask-slot] .ask-bubble');
  if (!el) return false;
  el.scrollIntoView({ block: 'center', behavior: 'smooth' });
  // Restart a running pulse.
  el.classList.remove(ATTENTION_CLASS);
  void el.offsetWidth;
  el.classList.add(ATTENTION_CLASS);
  window.setTimeout(() => el.classList.remove(ATTENTION_CLASS), ATTENTION_MS);
  // No keyboard focus: the first button is "Yes", and a stray Enter must not approve.
  return true;
}
