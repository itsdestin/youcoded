// The Android app's private copy of the chat last on screen, drawn at the next opening while the real page starts
// (index.html draws it, saved-chat.ts runs it). Plain markup only: nothing in it can run.
import { chatOnScreenForgotten, keepLastChat } from '../android-local-bridge';
import { lastComputer } from '../last-computer';
import { expandDraftTokens } from '../components/context-menu/compose-ref';

/** Whose chat is on screen: the connected computer's, or the phone's own (also while a computer is remembered but would not
 *  connect). index.html ignores a copy from anywhere but where this opening is going. */
export function savedPlace(): string {
  const c = localStorage.getItem('youcoded-remote-target') ? lastComputer() : null;
  return c ? `${c.host}:${c.port}` : 'phone';
}

/** Past this the oldest messages are left out: the copy is read before the first paint. */
const MAX_CHARS = 1_200_000;
const NOT_THE_CHAT = 'script, noscript, canvas, video, audio, object, embed, iframe, frame, .screen-view, .xterm, [role="dialog"], [role="tooltip"], [data-file-drop-highlight], [data-conversation-status], .last-chat-notice, .input-bar-mirror-content';

const attributesOf = (el: Element, keep: (name: string) => boolean): Record<string, string> =>
  Object.fromEntries([...el.attributes].filter((a) => keep(a.name)).map((a) => [a.name, a.value]));

/** The chat on screen as one element's markup, or null when there is nothing worth keeping. */
export function buildSavedChat(chat: { sessionId: string; conversation: string }): string | null {
  const root = document.getElementById('root');
  const shown = root?.querySelector<HTMLElement>(`[data-chat-session-id="${CSS.escape(chat.sessionId)}"]`);
  const entries = shown ? [...shown.querySelectorAll('.timeline-entry')] : [];
  const scroller = shown?.querySelector<HTMLElement>('.chat-scroll');
  if (!root || !scroller || entries.length === 0) return null;

  // Where the reader is: the end, or the topmost message in view and how far above the edge it starts.
  const atEnd = scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 40;
  const top = scroller.getBoundingClientRect().top;
  const first = entries.findIndex((e) => e.getBoundingClientRect().bottom > top);
  const offset = first >= 0 ? Math.round(entries[first].getBoundingClientRect().top - top) : 0;

  const page = root.cloneNode(true) as HTMLElement;
  // Panels lying over the app (Settings, drawers, their dimming) are not the chat. Scenery lets touches through and has no words.
  const live = root.querySelectorAll<HTMLElement>('*'); const copies = page.querySelectorAll('*');
  const over = [...live].flatMap((el, i) => {
    const look = getComputedStyle(el);
    return look.position === 'fixed' && !el.contains(shown!) && !el.querySelector('.input-bar-container') && (look.pointerEvents !== 'none' || el.textContent?.trim()) ? [copies[i]] : [];
  });
  if (!atEnd && first >= 0) page.querySelectorAll(`[data-chat-session-id="${CSS.escape(chat.sessionId)}"] .timeline-entry`)[first]?.setAttribute('data-saved-top', String(offset));
  // Typed words live in the box's value, which markup does not carry. Sent form: the copy cannot draw reference chips.
  const box = root.querySelector<HTMLTextAreaElement>('.input-bar-container textarea');
  const boxCopy = page.querySelector<HTMLTextAreaElement>('.input-bar-container textarea');
  if (box && boxCopy) { boxCopy.textContent = expandDraftTokens(box.value); boxCopy.removeAttribute('disabled'); }

  page.querySelectorAll('[data-chat-session-id]').forEach((el) => { if (el.getAttribute('data-chat-session-id') !== chat.sessionId) el.remove(); });
  page.querySelectorAll(NOT_THE_CHAT).forEach((el) => el.remove());
  over.forEach((el) => el.remove());
  // What was typed anywhere but the message box: keys and passwords among it.
  page.querySelectorAll('input').forEach((el) => el.removeAttribute('value'));
  page.querySelectorAll('textarea').forEach((el) => { if (el !== boxCopy) el.textContent = ''; });
  page.querySelectorAll('[data-screen-open]').forEach((el) => el.removeAttribute('data-screen-open'));
  page.querySelectorAll('*').forEach((el) => {
    for (const a of [...el.attributes]) {
      if (/^on/i.test(a.name) || a.name === 'autofocus' || a.name === 'aria-live' || (/^(href|src|srcset|action|formaction|xlink:href)$/i.test(a.name) && /^\s*(javascript|blob):/i.test(a.value))) el.removeAttribute(a.name);
    }
  });

  const holder = document.createElement('div');
  holder.id = 'last-chat';
  holder.dataset.place = savedPlace();
  holder.dataset.session = chat.sessionId;
  holder.dataset.conversation = chat.conversation;
  // The look: attributes and values the page's styles read from <html> and <body>, and the theme's own style sheets.
  const look = (name: string) => name === 'style' || name === 'class' || name.startsWith('data-');
  holder.dataset.html = JSON.stringify(attributesOf(document.documentElement, look));
  holder.dataset.body = JSON.stringify(attributesOf(document.body, look));
  document.head.querySelectorAll('style[id]').forEach((s) => { const c = document.createElement('style'); c.textContent = s.textContent; holder.append(c); });
  // A theme's own lettering, or the words would change shape when the live chat takes over.
  document.head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"][href^="https://fonts.googleapis.com/css2"]').forEach((l) => { const c = document.createElement('link'); c.rel = 'stylesheet'; c.href = l.href; holder.append(c); });
  page.removeAttribute('id');
  page.className = 'last-chat-page';
  holder.append(page);

  let html = holder.outerHTML;
  while (html.length > MAX_CHARS) {
    const left = [...page.querySelectorAll('.timeline-entry')];
    if (left.length < 2) return null;
    left.slice(0, Math.ceil(left.length / 3)).forEach((e) => e.remove());
    html = holder.outerHTML;
  }
  return html;
}

export function saveLastChat(chat: { sessionId: string; conversation: string }): boolean {
  if (chatOnScreenForgotten()) return false;
  const html = buildSavedChat(chat);
  if (html) keepLastChat(html);
  return html !== null;
}
