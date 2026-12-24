// project-copy-switch.ts — when a chat's project has finished copying, the chat switches BY ITSELF to full abilities (owner deck mesh-sync-project-copy-2, Q-6 "auto" / S-4).
//
// THE MECHANISM: the chat runs in the talk-only scratch location with restricted abilities. Claude Code cannot change its folder or abilities while it runs, so the chat is resumed, as the SAME conversation, in the real project.
// A conversation can be open once (resuming an open one just returns it), so the restricted tab has to END before the real one starts. That is the dangerous moment, so everything that can fail is checked BEFORE it, and if the
// real tab still does not start, the restricted chat is reopened exactly as it was and the unsent text is put back (review M2). In order:
//   1. wait until the tab is truly idle (no reply, no waiting message, no running tool, no compaction, no unanswered question, no file still uploading);
//   2. ask the engine where the project now is; if the tab got busy meanwhile, go back to 1 (review M3);
//   3. `swapTab`: one final check in the same breath as the close, then keep the unsent text, close, resume; on any failure reopen the restricted chat; the text always comes back (it is saved before the close).
// A native chat is not switched here: its model has to be picked again on resume and the tab would close before that picker could fail safely, so it keeps working as before and the strip says how to reopen it.
import type { MeshFailure } from '../../../shared/mesh-devices-types';
import { reportContinueFailure } from './continue-failure';
import type { MeshContinueResult, MeshResumeTarget } from '../../../shared/mesh-devices-types';
import { getCopy, setSwitching } from '../../state/project-copy';
import { chatIdOf, type SessionChatInfo } from './session-chat';
import { reportFailure } from '../../utils/report-failure';
import type { SessionChatState } from '../../state/chat-types';
import { HISTORY_EXPAND_PROMPT_ID } from '../../state/chat-types';
import { byKind, meshKindOf } from '../../../shared/mesh-chat-kind';

/** Is anything in progress in this tab that closing it would cut? (review S4: the real state fields) */
// WHY these questions do not count (Z1, live run 18: the switch sat 126 s behind the restricted chat's own "Trust this folder?"): Claude Code asks them only BEFORE a session starts, so while one is unanswered nothing
// is running and closing the tab cuts nothing. The real chat that replaces it asks its own question for the project's folder.
// WHY NOT when a message of the person's is on its way (H1): a message the app has admitted (a bubble not yet echoed by the transcript, or any bubble after the last reply) has not reached Claude Code and exists nowhere else;
// closing the tab would lose it. (A send is refused while such a question is up, so this is a safety net: a refused one stays in the message box and is kept as the draft.)
const STARTUP_ONLY_QUESTIONS = new Set(['Trust This Folder?', 'Security notes', 'Allow External Imports?', 'New MCP Server Found']);
function messageOnItsWay(s: SessionChatState): boolean {
  let afterReply = false;
  for (let i = s.timeline.length - 1; i >= 0; i--) {
    const e = s.timeline[i];
    if (e.kind === 'assistant-turn') return afterReply;
    if (e.kind === 'user' && !e.sendRefused) { if (e.pending) return true; afterReply = true; }   // a refused bubble's text is back in the message box (the draft), so it is not "on its way"
  }
  return afterReply;
}
export function tabBusy(s: SessionChatState | undefined): boolean {
  if (!s) return false;
  const onlyStartupQuestions = !messageOnItsWay(s);
  return !!s.isThinking || s.queuedMessages.length > 0 || !!s.currentTurnId || s.activeTurnToolIds.size > 0 || !!s.compactionPending
    || s.timeline.some((e) => e.kind === 'prompt' && !e.prompt.completed && e.prompt.promptId !== HISTORY_EXPAND_PROMPT_ID && !(onlyStartupQuestions && STARTUP_ONLY_QUESTIONS.has(e.prompt.title)));
}

export interface Draft { text: string; attachments: string[] }
export type SwapOutcome = 'switched' | 'busy' | 'failed-restored' | 'failed-lost';
export interface SwapDeps {
  chat: string; oldId: string;
  /** SYNCHRONOUS: anything in progress in the tab, including a file still uploading in its box */
  busy(id: string): boolean;
  readDraft(id: string): Draft;
  /** keep the text for whichever tab of this chat appears next, and persist it first */
  stash(chat: string, draft: Draft, oldId: string): void;
  destroy(id: string): Promise<unknown>;
  resume(): Promise<boolean>;
  /** Resolves true once the new chat has really started (Claude Code's own first-time questions, such as "Trust this folder?", are answered), false when it ended instead (the person declined). U2: the switch is complete only then. */
  started(): Promise<boolean>;
  /** Close the new tab that ended without starting (a local close). */
  discardNew(): Promise<unknown>;
  reopenRestricted(chat: string): Promise<boolean>;
}
/** Close the restricted tab and open the real one; never leave the chat without a tab or lose what was typed. */
export async function swapTab(d: SwapDeps): Promise<SwapOutcome> {
  // WHY nothing awaits between this check, the read and the close call: a message sent a moment ago must be answered, not dropped (review M3)
  if (d.busy(d.oldId)) return 'busy';
  const draft = d.readDraft(d.oldId);
  d.stash(d.chat, draft, d.oldId);
  const closing = d.destroy(d.oldId);
  try {
    await closing;
    if (await d.resume()) {
      // WHY the switch counts only once the chat has started (U2): a copied project asks "Trust this folder?" the first time; Claude Code's own question is shown by the app's normal prompt and is never answered for the person.
      // If it is declined the chat ends, so the new tab is closed and the restricted chat comes back, as for any failed switch.
      if (await d.started()) return 'switched';
      await d.discardNew();
    }
  } catch (cause) {
    reportFailure({ what: 'open the chat in its project', cause, where: 'project-copy.swap', show: 'log-only' });
  }
  // the real tab did not start: put the chat back as it was (restricted, same conversation); its text comes back with it
  try { return (await d.reopenRestricted(d.chat)) ? 'failed-restored' : 'failed-lost'; } catch (cause) {
    reportFailure({ what: 'reopen the chat after the switch failed', cause, where: 'project-copy.swap', show: 'log-only' });
    return 'failed-lost';
  }
}

/**
 * Put a chat back as it was (restricted, this device, same history) after the real chat could not start or its folder question was declined (R5). Only a REAL start counts: with the project here, a plain `continueHere` just says where to resume and
 * starts nothing, which is how a declined question used to leave no chat at all while claiming it was restored.
 */
export async function reopenRestrictedChat(chat: string, mesh: { continueHere(r: { chatId: string; talkOnly: true; restricted: true }): Promise<{ ok: boolean; started?: boolean; failure?: MeshFailure }> } | undefined, show: (chat: string) => unknown): Promise<boolean> {
  const r = await mesh?.continueHere({ chatId: chat, talkOnly: true, restricted: true });
  // WHY told: this device could not start it; the chat either went back (and is watched again) or stayed here with a Try again (continue-failure.ts)
  if (r?.failure?.here) reportContinueFailure(r.failure, 'project-copy.reopen');
  if (!(r?.ok === true && r.started === true)) return false;
  void show(chat);
  return true;
}

export interface SwitchDeps {
  tabs(): Promise<SessionChatInfo[]>;
  /** this window holds the tab (a second window must not also run the switch) */
  owns(id: string): boolean;
  /** true while anything is in progress in the tab */
  busy(sessionId: string): boolean;
  /** tell `cb` when that tab's state may have changed; returns the unsubscribe */
  watch(sessionId: string, cb: () => void): () => void;
  continueInfo(chat: string): Promise<MeshContinueResult>;
  swap(a: { chat: string; claudeSessionId: string; target: MeshResumeTarget; oldId: string }): Promise<SwapOutcome>;
  /** write the one "switched" line in the app log (fire and forget) */
  noteSwitched?(): void;
  /** how often to look again whether the tab is still there while waiting */
  pollMs?: number;
}

const inProgress = new Set<string>();
let realDeps: SwitchDeps | null = null;
/** The component that knows the chat store gives the real dependencies once (so the strip's Try again can run the same switch). */
export function installSwitchDeps(d: SwitchDeps | null): void { realDeps = d; }
export function retrySwitch(chat: string): Promise<void> { setSwitching(chat, 'waiting-reply'); return realDeps ? runSwitch(chat, realDeps) : Promise.resolve(); }
/** Tests only. */
export function resetSwitchForTests(): void { inProgress.clear(); realDeps = null; }

/** Wait until the tab is idle. Resolves 'gone' when the tab disappears while waiting (the subscription and timer are dropped either way). */
function untilIdle(id: string, d: SwitchDeps): Promise<'idle' | 'gone'> {
  return new Promise((resolve) => {
    if (!d.busy(id)) { resolve('idle'); return; }
    let off = () => {}; let timer: ReturnType<typeof setInterval> | undefined;
    const end = (r: 'idle' | 'gone'): void => { off(); if (timer) clearInterval(timer); resolve(r); };
    off = d.watch(id, () => { if (!d.busy(id)) end('idle'); });
    timer = setInterval(() => { void d.tabs().then((l) => { if (!l.some((s) => s.id === id)) end('gone'); }, () => undefined); }, d.pollMs ?? 2000);
  });
}

/** Run the switch for one chat whose copy is done. Safe to call again: one switch per chat at a time. */
export async function runSwitch(chat: string, d: SwitchDeps): Promise<void> {
  if (inProgress.has(chat)) return;
  const v = getCopy(chat);
  if (!v || v.phase !== 'done') return;
  inProgress.add(chat);
  const fail = (cause: unknown, to: 'failed' | 'lost' = 'failed'): void => {
    setSwitching(chat, to);
    reportFailure({ what: 'switch the chat to using its project files', cause, where: 'project-copy.switch', show: 'log-only' });
  };
  // One try of the switch. 'again' = the tab got busy again while the engine was asked, or at the final check (review M3): wait for it to be idle once more.
  const attempt = async (): Promise<'again' | 'done'> => {
    const tab = (await d.tabs()).find((s) => chatIdOf(s) === chat);
    // nothing to switch: the chat is not open here, it already runs in the real project, or another window holds it
    if (!tab || !tab.projectNotHere || !d.owns(tab.id)) { setSwitching(chat, undefined); return 'done'; }
    if (byKind(meshKindOf(tab.provider), { 'claude-code': false, native: true, antigravity: true })) { setSwitching(chat, 'manual'); return 'done'; }
    // WHY only when something really is in progress (D4: the live run said "still replying" with no reply running, while the engine was merely being asked): the sentence is true only then
    if (d.busy(tab.id)) setSwitching(chat, 'reply-wait'); else setSwitching(chat, 'switching');
    if ((await untilIdle(tab.id, d)) === 'gone') { setSwitching(chat, undefined); return 'done'; }
    const r = await d.continueInfo(chat);
    if (!r.ok || !r.resume || !tab.resumeSessionId) { fail(r.ok ? 'no place for the project came back' : r.failure.reason); return 'done'; }
    // closed by the person while the engine was asked: a closed chat is not opened again
    if (!(await d.tabs()).some((s) => s.id === tab.id)) { setSwitching(chat, undefined); return 'done'; }
    // a message may have been sent while the engine was asked: look again before going on
    if (d.busy(tab.id)) return 'again';
    setSwitching(chat, 'switching');
    const out = await d.swap({ chat, claudeSessionId: tab.resumeSessionId, target: r.resume, oldId: tab.id });
    if (out === 'busy') return 'again';
    // WHY one quiet line on success (Y4/Z2): a live run could only see the switch happen. It goes through the app (renderer console lines never reach desktop.log); nothing is passed, so no chat text or name is in it.
    if (out === 'switched') { try { d.noteSwitched?.(); } catch (cause) { reportFailure({ what: 'note the switch in the log', cause, where: 'project-copy.switch', show: 'log-only' }); } setSwitching(chat, undefined); } else fail(out, out === 'failed-lost' ? 'lost' : 'failed');
    return 'done';
  };
  try {
    for (let round = 0; round < 60; round++) if ((await attempt()) === 'done') return;
    fail('the chat stayed busy');
  } catch (cause) {
    fail(cause);
  } finally {
    inProgress.delete(chat);
  }
}

export interface Stash { text: string; attachments: string[]; oldId: string; restoreTo: string | null }
/**
 * Keep the unsent text of a tab that is about to be replaced by its chat's new tab, so it reaches that new tab (planStashDelivery). Nothing is kept for an empty box. Returns whether something was kept.
 * WHY here and pure (two-computer run 5): "Continue here" after a project copy closed the watched tab and the typed-but-unsent text went with it; the no-files switch already carried it over.
 */
export function keepDraftForReplace(stash: Map<string, Stash>, chat: string, draft: { text: string; attachments: string[] }, oldId: string, currentTab: string | null): boolean {
  if (draft.text.trim() === '' && draft.attachments.length === 0) return false;
  stash.set(chat, { ...draft, oldId, restoreTo: currentTab !== oldId ? currentTab : null });
  return true;
}
export interface DeliveryStep { chat: string; tabId: string; text: string; attachments: string[]; restoreTo: string | null }
/**
 * Which kept texts can be delivered now: a tab of the chat (other than the one that was closed) exists. The text goes ONLY into that tab's own `initialInput`; `restoreTo` is the tab the person was on, so a tab that was
 * not on screen is not left with the screen taken (review M4). Pure, so the rules are tested without the app.
 */
export function planStashDelivery(stash: ReadonlyMap<string, Stash>, sessions: ReadonlyArray<{ id: string; provider?: string; resumeSessionId?: string }>): DeliveryStep[] {
  const out: DeliveryStep[] = [];
  for (const [chat, k] of stash) {
    const next = sessions.find((s) => s.id !== k.oldId && s.provider !== 'shell' && chatIdOf(s) === chat);
    if (!next) continue;
    out.push({ chat, tabId: next.id, text: k.text, attachments: k.attachments, restoreTo: k.restoreTo && sessions.some((s) => s.id === k.restoreTo) ? k.restoreTo : null });
  }
  return out;
}
