// agy-notice.ts — the notice before this computer's first Antigravity chat, for every screen of this window.
//
// The computer decides whether it is needed and remembers the answer; this only asks. Two ways lead to the question:
//   - a new-chat form asks BEFORE it closes (gateAgyNotice), so Cancel leaves the form as it was filled in. Where this window has not
//     heard from the computer yet, the form has closed by then: its start answers 'declined' and the form puts itself back;
//   - every start and reopening goes through createWithAgyNotice, which also asks when the computer itself refuses. That covers a screen
//     that had not heard from the computer yet, and one that reopens a chat without a form.
// WHY a tiny store and not React state in App: the buddy window, the forms and App's own start all share one open question (floating-notices.ts
// does the same for notices). <AgyNoticeDialog> draws it.
import { parseAgyError } from '../../shared/agy-errors';
import type { AgyInstallResult, AgyNotice } from '../../shared/agy-notice';
import type { SessionCreateArgs } from '../../shared/session-create-args';
import { startedHere } from './screen-place';

/** What a "start a chat" hands back to the form that asked, when the person pressed Cancel on the notice: the form comes back as it was filled in. */
export type StartAnswer = 'declined' | undefined;

/** The person pressed Cancel: no chat was started and nothing is wrong. Callers go back to where they were, without an error. */
export class AgyNoticeDeclined extends Error {
  constructor() { super('The notice about Antigravity chats was not accepted.'); this.name = 'AgyNoticeDeclined'; }
}

/** `plugin` undefined = not heard yet. WHY not false: the words would leave out a plugin that is there. */
interface State { needed: boolean; plugin: boolean | undefined; asking: boolean }
const START: State = { needed: false, plugin: undefined, asking: false };
let state = START;
/** Accepted here and not yet told to the computer: it rides on the next start (session:create). */
let accepted = false;
let waiting: Array<(ok: boolean) => void> = [];
const listeners = new Set<() => void>();
function set(change: Partial<State>): void { state = { ...state, ...change }; for (const l of [...listeners]) l(); }

export const subscribeAgyNotice = (l: () => void): (() => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
export const getAgyNotice = (): State => state;

/** What the computer says (status:data). Null/absent = an older computer, or one that cannot say: its own refusal still asks. */
export function noteAgyNotice(notice: AgyNotice | null | undefined): void {
  if (!notice) return;
  // WHY `accepted` wins: this push can have been built just before the answer reached the computer.
  const needed = notice.needed && !accepted;
  if (needed !== state.needed || notice.plugin !== state.plugin) set({ needed, plugin: notice.plugin });
}

/** The settings card asked the computer directly; that can be long before the next status:data says the same. */
export function noteAgyPluginHere(plugin: boolean): void { if (plugin !== state.plugin) set({ plugin }); }

/** Show the notice and wait for the answer. Several chats waiting at once share one question. */
function ask(): Promise<boolean> {
  return new Promise((resolve) => { waiting.push(resolve); if (!state.asking) set({ asking: true }); });
}

export function answerAgyNotice(ok: boolean): void {
  const asked = waiting;
  waiting = [];
  if (ok) accepted = true;
  set({ asking: false, ...(ok ? { needed: false } : {}) });
  for (const resolve of asked) resolve(ok);
}

/**
 * For a form about to start an Antigravity chat: runs `proceed` at once when nothing has to be asked, else only after Continue. `onShow` /
 * `onSettle` as in useFirstTimeGate (the session strip hides its popover meanwhile).
 */
export function gateAgyNotice(proceed: () => void, o: { onShow?: () => void; onSettle?: () => void } = {}): void {
  if (!state.needed) { proceed(); return; }
  o.onShow?.();
  void ask().then((ok) => { o.onSettle?.(); if (ok) proceed(); });
}

/** The start itself. WHY a new chat is marked here, and not around createWithAgyNotice: the notice can stay open for minutes, and a chat that
 *  appears by itself meanwhile (one started on a phone) would be taken for this one. A reopening is not marked: App knows those itself. */
const create = (args: SessionCreateArgs & { agyNoticeAccepted?: boolean }): Promise<any> => {
  const start: Promise<any> = window.claude.session.create(args);
  return args.resumeSessionId ? start : startedHere(start);
};

/**
 * Start or reopen a chat. Anything but Antigravity goes straight through. Throws AgyNoticeDeclined after Cancel, and where the notice was
 * accepted but `stillWanted` says the form behind it no longer asks for this chat (the Tab key reaches it): then the form waits for Create.
 */
export async function createWithAgyNotice(args: SessionCreateArgs, stillWanted: () => boolean = () => true): Promise<any> {
  if (args.provider !== 'antigravity') return create(args);
  for (;;) {
    if (state.needed && (!await ask() || !stillWanted())) throw new AgyNoticeDeclined();
    try {
      return await create(accepted ? { ...args, agyNoticeAccepted: true } : args);
    } catch (error) {
      const refused = parseAgyError(error instanceof Error ? error.message : String(error ?? ''));
      if (refused?.code !== 'notice-required') throw error;
      accepted = false;
      set({ needed: true, plugin: refused.detail === 'plugin' });
    } finally { accepted = false; } // told, or never arrived: then the computer asks again. Never kept for another computer's chat.
  }
}

/**
 * Install Antigravity (Google's installer, on the computer), asking the notice first, as a first chat does: installing accepts Google's terms.
 * WHY the same loop as createWithAgyNotice: this window may not have heard yet that the notice is needed; the computer then refuses, and the
 * question is asked here. Accepted = remembered by the computer, so the first chat does not ask again. 'declined' = Cancel; nothing ran.
 */
export async function installWithAgyNotice(running?: () => void): Promise<AgyInstallResult | 'declined'> {
  const api = (window as any).claude?.antigravity as { install?: (o?: { noticeAccepted?: boolean }) => Promise<AgyInstallResult> } | undefined;
  if (!api?.install) return { success: false };
  for (;;) {
    if (state.needed && !await ask()) return 'declined';
    let result: AgyInstallResult;
    running?.(); // WHY here: the screen says "Installing…" only once the notice is out of the way
    try { result = await api.install(accepted ? { noticeAccepted: true } : undefined); }
    finally { accepted = false; }
    if (result.notice !== 'required') return result;
    set({ needed: true, plugin: result.plugin === true });
  }
}

/** Tests only: a fresh window. */
export function resetAgyNotice(): void { state = START; accepted = false; waiting = []; }
