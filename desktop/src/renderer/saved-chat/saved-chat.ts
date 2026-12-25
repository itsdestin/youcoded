// The saved copy while it is on screen: typing in it, a message sent from it, and giving way to the live chat.
// index.html draws it before this code is loaded and keeps what was pressed meanwhile (`__ycLastChat`).
import { useSyncExternalStore } from 'react';
import { leaveDraftAt } from '../state/draft-recovery';
import { pastTabId } from '../state/past-chat-reader';

interface Early { send?: () => void; /** Send stays dim: nothing can take a message, or one is already waiting. */ held?: boolean; refresh?: () => void; sendAsked?: boolean; typed?: boolean }
const early = (): Early => ((window as unknown as { __ycLastChat?: Early }).__ycLastChat ??= {});

const listeners = new Set<() => void>();
const emit = () => { for (const l of [...listeners]) l(); };
/** A message sent from the copy, drawn there and waiting for the live chat. */
let sent: { text: string; bubble: HTMLElement } | null = null;
let leaving = false;
let nothingTakes = false;
const refreshSend = () => { early().held = nothingTakes || !!sent; early().refresh?.(); };

const holder = (): HTMLElement | null => (typeof document === 'undefined' || leaving ? null : document.getElementById('last-chat'));
const box = (): HTMLTextAreaElement | null => holder()?.querySelector<HTMLTextAreaElement>('.input-bar-container textarea') ?? null;
const scroller = (within: ParentNode | null | undefined) => within?.querySelector<HTMLElement>('.chat-scroll') ?? null;

export const savedChatShown = (): boolean => !!holder();
export const useSavedChatShown = (): boolean => useSyncExternalStore((l) => { listeners.add(l); return () => { listeners.delete(l); }; }, savedChatShown);

export function savedChatIs(sessionId: string, conversation: string): boolean {
  const d = holder()?.dataset;
  return !!d && (d.session === sessionId || d.conversation === conversation);
}
export const savedConversation = (): string | null => holder()?.dataset.conversation ?? null;
/** Words were typed into or sent from this chat, so the app must open it and no other. */
export const savedChatHeld = (): boolean => !!holder() && (!!sent || !!early().typed);

function sendFromCopy(): void {
  const input = box(); const el = holder();
  const text = input?.value.trim();
  if (!input || !el || !text || sent || nothingTakes) return;
  const entries = [...el.querySelectorAll('.timeline-entry')];
  const like = [...entries].reverse().find((e) => e.querySelector('.user-bubble'));
  const bubble = (like?.cloneNode(true) as HTMLElement | undefined) ?? document.createElement('div');
  if (!like) { bubble.className = 'timeline-entry flex justify-end px-4 py-1'; bubble.innerHTML = '<div class="user-bubble max-w-[80%] break-words rounded-2xl rounded-br-sm bg-accent px-5 py-3 text-sm text-on-accent whitespace-pre-wrap"></div>'; }
  bubble.querySelector('.user-bubble')!.textContent = text;
  entries.at(-1)?.after(bubble);
  sent = { text, bubble };
  input.value = '';
  input.style.height = '';
  refreshSend();
  const s = scroller(el); if (s) s.scrollTop = s.scrollHeight;
}

export function holdSending(on: boolean): void {
  nothingTakes = on;
  refreshSend();
}

/** Nothing can take the message for now: it goes back in the box, where the notice above it says why. */
export function returnSentToBox(): void {
  const input = box();
  if (!sent || !input) return;
  sent.bubble.remove();
  input.value = [sent.text, input.value].filter((t) => t.trim()).join('\n\n');
  early().typed = true;
  sent = null;
  refreshSend();
}

/** Where the gate's notice goes: directly above the copy's message box, under the chips, as in InputBar. */
export function savedChatNoticeSlot(): HTMLElement | null {
  const bar = holder()?.querySelector('.input-bar-container');
  if (!bar) return null;
  let slot = bar.querySelector<HTMLElement>(':scope > .last-chat-notice');
  if (!slot) { slot = document.createElement('div'); slot.className = 'last-chat-notice'; bar.insertBefore(slot, [...bar.children].find((c) => c.contains(box())) ?? null); }
  return slot;
}

/** What the live message box takes over. Null words: nothing was changed, so its own saved draft stands. */
export interface TakenOver { text: string | null; send: boolean; /** Typed after that message was sent. */ next: string; focus: { start: number; end: number } | null }

export function takenOver(): TakenOver {
  const input = box();
  const typing = !!input && document.activeElement === input;
  const typedSince = input?.value ?? '';
  return {
    text: sent ? sent.text : early().typed ? typedSince : null,
    send: !!sent,
    next: sent ? typedSince : '',
    focus: typing ? { start: input!.selectionStart, end: input!.selectionEnd } : null,
  };
}

/** Puts the live chat where the reader was in the copy: the same message at the same height. */
export function holdReadersPlace(live: HTMLElement): void {
  const from = scroller(holder()); const to = scroller(live);
  if (!from || !to || sent || from.scrollHeight - from.scrollTop - from.clientHeight < 40) return;
  const words = (e: Element) => (e.textContent ?? '').trim().slice(0, 200);
  const top = from.getBoundingClientRect().top;
  const entry = [...from.querySelectorAll('.timeline-entry')].find((e) => e.getBoundingClientRect().bottom > top && words(e));
  const same = entry && [...to.querySelectorAll('.timeline-entry')].reverse().find((e) => words(e) === words(entry));
  if (!entry || !same) return;
  // The chat follows its end until a person scrolls away; an upward wheel is how it hears that (use-stick-to-bottom.ts).
  to.dispatchEvent(new WheelEvent('wheel', { deltaY: -1 }));
  to.scrollTop += same.getBoundingClientRect().top - to.getBoundingClientRect().top - (entry.getBoundingClientRect().top - top);
}

/** Where this chat's own message box looks for its words. The phone's chats get a new id each run, so theirs wait with the conversation. */
function draftPlace(): [place: string, key: string] | null {
  const d = holder()?.dataset;
  if (!d?.session || !d.conversation) return null;
  return d.place === 'phone' ? ['', `composer:${pastTabId(d.conversation)}`] : [d.place!, `composer:${d.session}`];
}
function keepWords(): void {
  const at = draftPlace(); const text = [sent?.text ?? '', box()?.value ?? ''].filter((t) => t.trim()).join('\n\n');
  if (at && savedChatHeld() && text) leaveDraftAt(at[0], at[1], { text, conversation: holder()!.dataset.conversation });
}
/** The phone may stop an app that is off screen, so words not handed over yet are on disk for as long as it is. */
function keepWordsWhileAway(): void {
  if (document.visibilityState === 'hidden') { keepWords(); return; }
  const at = draftPlace();
  if (at && savedChatHeld()) leaveDraftAt(at[0], at[1], null);
}

/** The person leaves the computer this copy came from: typed words wait in that chat's box for when they are back. */
export function leaveSavedChat(): void {
  returnSentToBox();
  keepWords();
  endSavedChat();
}

/** The live chat is drawn: the copy goes. */
export function endSavedChat(): void {
  const el = holder();
  if (!el) return;
  leaving = true;
  document.removeEventListener('visibilitychange', keepWordsWhileAway);
  sent = null;
  const w = window as unknown as { __ycLastChat?: Early }; w.__ycLastChat = {};
  el.classList.add('last-chat--leaving');
  setTimeout(() => { el.remove(); leaving = false; }, 140);
  emit();
}

/** What the live chat does for itself: the messages end above the message box and its notice, and follow the keyboard. */
function keepEndInView(): void {
  const el = holder(); const s = scroller(el); const bar = el?.querySelector<HTMLElement>('.bottom-float');
  if (!el || !s || !bar || typeof ResizeObserver === 'undefined') return;
  const isAtEnd = () => s.scrollHeight - s.scrollTop - s.clientHeight < 40;
  let atEnd = isAtEnd();
  s.addEventListener('scroll', () => { atEnd = isAtEnd(); }, { passive: true });
  const sizes = new ResizeObserver(() => {
    const follow = atEnd;
    el.style.setProperty('--bottom-chrome-height', `${bar.offsetHeight}px`);
    if (follow) s.scrollTop = s.scrollHeight;
  });
  sizes.observe(s); sizes.observe(bar);
}

if (typeof document !== 'undefined' && document.getElementById('last-chat')) {
  early().send = sendFromCopy;
  if (early().sendAsked) sendFromCopy();
  keepEndInView();
  document.addEventListener('visibilitychange', keepWordsWhileAway);
}
