// The notice before this computer's first Antigravity chat, shared by every screen of this
// window (a store, not App state). The computer decides whether it is needed. A new-chat form
// asks before closing (gateAgyNotice, so Cancel keeps the form); every start also goes through
// createWithAgyNotice, which asks when the computer refuses. <AgyNoticeDialog> draws it.
import { parseAgyError } from '../../shared/agy-errors';
import type { AgyInstallResult, AgyNotice } from '../../shared/agy-notice';
import type { SessionCreateArgs } from '../../shared/session-create-args';
import { startedHere } from './screen-place';

/** A form's start returns this on Cancel, so it comes back as filled in. */
export type StartAnswer = 'declined' | { opened: string } | undefined;

/** Cancel was pressed: nothing started, no error. */
export class AgyNoticeDeclined extends Error {
  constructor() { super('The notice about Antigravity chats was not accepted.'); this.name = 'AgyNoticeDeclined'; }
}

/** `plugin` undefined = not heard yet; false would wrongly omit a plugin that is there. */
interface State { needed: boolean; plugin: boolean | undefined; asking: boolean }
const START: State = { needed: false, plugin: undefined, asking: false };
let state = START;
/** Accepted here, sent with the next session:create. */
let accepted = false;
let waiting: Array<(ok: boolean) => void> = [];
const listeners = new Set<() => void>();
function set(change: Partial<State>): void { state = { ...state, ...change }; for (const l of [...listeners]) l(); }

export const subscribeAgyNotice = (l: () => void): (() => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
export const getAgyNotice = (): State => state;

/** From status:data. Absent = an older computer: its refusal still asks. */
export function noteAgyNotice(notice: AgyNotice | null | undefined): void {
  if (!notice) return;
  // `accepted` wins: this push may predate the answer reaching the computer.
  const needed = notice.needed && !accepted;
  if (needed !== state.needed || notice.plugin !== state.plugin) set({ needed, plugin: notice.plugin });
}

/** Asked directly by settings, ahead of the next status:data. */
export function noteAgyPluginHere(plugin: boolean): void { if (plugin !== state.plugin) set({ plugin }); }

/** Several chats waiting share one question. */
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

/** For a form about to start a chat: runs `proceed` at once, or only after Continue. */
export function gateAgyNotice(proceed: () => void, o: { onShow?: () => void; onSettle?: () => void } = {}): void {
  if (!state.needed) { proceed(); return; }
  o.onShow?.();
  void ask().then((ok) => { o.onSettle?.(); if (ok) proceed(); });
}

/** A new chat is marked here, not around createWithAgyNotice: the notice can stay open for
 *  minutes and a chat from elsewhere would be mistaken for this one. */
const create = (args: SessionCreateArgs & { agyNoticeAccepted?: boolean }): Promise<any> => {
  const start: Promise<any> = window.claude.session.create(args);
  return args.resumeSessionId ? start : startedHere(start);
};

/** Start or reopen a chat. Throws AgyNoticeDeclined after Cancel, or if `stillWanted` says the
 *  form no longer asks for it (then the form waits for Create). */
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
    } finally { accepted = false; } // never kept for another computer's chat
  }
}

/** Install Antigravity, asking the notice first (installing accepts Google's terms), with the
 *  same refusal loop as createWithAgyNotice. 'declined' = nothing ran. */
export async function installWithAgyNotice(running?: () => void): Promise<AgyInstallResult | 'declined'> {
  const api = window.claude?.antigravity as { install?: (o?: { noticeAccepted?: boolean }) => Promise<AgyInstallResult> } | undefined;
  if (!api?.install) return { success: false };
  for (;;) {
    if (state.needed && !await ask()) return 'declined';
    let result: AgyInstallResult;
    running?.(); // only once the notice is out of the way
    try { result = await api.install(accepted ? { noticeAccepted: true } : undefined); }
    finally { accepted = false; }
    if (result.notice !== 'required') return result;
    set({ needed: true, plugin: result.plugin === true });
  }
}

/** Tests only. */
export function resetAgyNotice(): void { state = START; accepted = false; waiting = []; }
