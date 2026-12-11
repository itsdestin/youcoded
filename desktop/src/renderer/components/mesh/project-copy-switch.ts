// project-copy-switch.ts — when a chat's project has finished copying, the chat switches BY ITSELF to full abilities (owner deck mesh-sync-project-copy-2, Q-6 "auto" / S-4).
//
// THE MECHANISM (the simplest one that is safe): the chat is running in the talk-only scratch location with restricted abilities (the project was not here). Claude Code cannot change its own folder or abilities while it runs, so the chat
// is resumed, as the SAME conversation, in the real project, the way "Continue here" and the Resume list already do it:
//   1. wait until the assistant is not replying and no message of yours is waiting to be sent (a reply is never cut);
//   2. ask the engine for the chat's place on this device (`continueHere` without talkOnly: the chat is already this device's, so it only answers where the project now is);
//   3. hand the app's own resume (`youcoded:resume-here`, App.tsx) that place, naming the tab to replace: the app closes the talk-only tab, starts the real one on the same conversation id and gives the typed text back.
// WHY the old tab is closed BEFORE the new one starts (not after): a conversation can be open once; opening it again while the first is alive would just hand back the first (resume admission).
// FAILURE: if the engine or the resume fails, the strip says so (a warning with Try again) and nothing is lost: the conversation and every message are in the chat's file. If the resume fails AFTER the old tab was closed, the
// app's own "Couldn't resume this conversation" notice (with Try again) is raised as for any resume, and the chat is in the Resume list as before.
import type { MeshContinueResult, MeshResumeTarget } from '../../../shared/mesh-devices-types';
import { getCopy, setSwitching } from '../../state/project-copy';
import { chatIdOf, type SessionChatInfo } from './session-chat';
import { reportFailure } from '../../utils/report-failure';

export interface SwitchDeps {
  tabs(): Promise<SessionChatInfo[]>;
  /** true while the assistant is writing a reply, or a message is waiting to be sent */
  busy(sessionId: string): boolean;
  /** tell `cb` when that tab's state may have changed (a reply ended, a message went); returns the unsubscribe */
  watch(sessionId: string, cb: () => void): () => void;
  continueInfo(chat: string): Promise<MeshContinueResult>;
  resume(a: { claudeSessionId: string; target: MeshResumeTarget; switchFrom: string }): Promise<boolean>;
}

const inProgress = new Set<string>();
let realDeps: SwitchDeps | null = null;
/** The component that knows the chat store gives the real dependencies once (so the strip's Try again can run the same switch). */
export function installSwitchDeps(d: SwitchDeps | null): void { realDeps = d; }
export function retrySwitch(chat: string): Promise<void> { return realDeps ? runSwitch(chat, realDeps) : Promise.resolve(); }

/** Wait until the tab is idle (or gone). Resolves at once when it already is. */
function untilIdle(id: string, d: SwitchDeps): Promise<void> {
  return new Promise((resolve) => {
    if (!d.busy(id)) { resolve(); return; }
    const off = d.watch(id, () => { if (!d.busy(id)) { off(); resolve(); } });
  });
}

/** Run the switch for one chat whose copy is done. Safe to call again: one switch per chat at a time. */
export async function runSwitch(chat: string, d: SwitchDeps): Promise<void> {
  if (inProgress.has(chat)) return;
  const v = getCopy(chat);
  if (!v || v.phase !== 'done') return;
  inProgress.add(chat);
  try {
    const find = async (): Promise<SessionChatInfo | undefined> => (await d.tabs()).find((s) => chatIdOf(s) === chat);
    let tab = await find();
    // nothing to switch: the chat is not open here, or it already runs in the real project (a chat opened later starts normally, the project is here)
    if (!tab || !tab.projectNotHere) { setSwitching(chat, undefined); return; }
    setSwitching(chat, 'waiting-reply');
    await untilIdle(tab.id, d);
    tab = await find();   // the person may have closed it while it waited
    if (!tab || !tab.projectNotHere) { setSwitching(chat, undefined); return; }
    setSwitching(chat, 'switching');
    const r = await d.continueInfo(chat);
    if (!r.ok || !r.resume || !tab.resumeSessionId) {
      setSwitching(chat, 'failed');
      reportFailure({ what: 'switch the chat to using its project files (it keeps working as before)', cause: r.ok ? 'no place for the project came back' : r.failure.reason, where: 'project-copy.switch', show: 'log-only' });
      return;
    }
    const ok = await d.resume({ claudeSessionId: tab.resumeSessionId, target: r.resume, switchFrom: tab.id });
    setSwitching(chat, ok ? undefined : 'failed');
  } catch (cause) {
    setSwitching(chat, 'failed');
    reportFailure({ what: 'switch the chat to using its project files (it keeps working as before)', cause, where: 'project-copy.switch', show: 'log-only' });
  } finally {
    inProgress.delete(chat);
  }
}
