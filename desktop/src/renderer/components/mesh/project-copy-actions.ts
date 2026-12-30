// project-copy-actions.ts — starting a copy, and starting it again. No screen here: the popup, the strip's Try again and the tests all call these.
import type { MeshFetchEvent, MeshFetchFactsResult, MeshFetchFailure, MeshFetchStartResult } from '../../../shared/mesh-devices-types';
import { abandonCopy, beginCopy, getCopy, noteCopyEvent, rememberCopyMeta } from '../../state/project-copy';
import { byKind, kindOfChatId } from '../../../shared/mesh-chat-kind';
import { tabRunsChat } from '../../../shared/chat-identity';

const mesh = () => (typeof window === 'undefined' ? undefined : window.claude?.mesh);
const failed = (reason: MeshFetchFailure['reason']): { ok: false; failure: MeshFetchFailure } => ({ ok: false, failure: { reason } });

/** What a copy would do (the confirmation's facts), for a chat or for the version a watch strip shows. A thrown call is the engine's plain `error`: no cause is known, so none is named. */
export async function copyFacts(target: { chatId?: string; version?: string }): Promise<MeshFetchFactsResult> {
  const b = mesh();
  if (!b?.fetchProjectFacts) return failed('off');
  try { return await b.fetchProjectFacts(target); } catch { return failed('error'); }
}

/** How long a start may take to answer before it is reported as the general error. */
export const START_ANSWER_MS = 30_000;
/**
 * Right after a start was accepted: has the copy already been refused? Returns the refusal when it has, else null (it is going; a LATER refusal shows on the strip, which keeps it).
 * WHY (live run 9): the holder's refusal (`holder-cannot-share`) can reach the window before the answer to "start" does, and "start ok" is not "it works". No waiting here on purpose: a wait would delay the chat opening on every good copy.
 */
export function earlyRefusal(chat: string, job: string): MeshFetchFailure | null {
  const v = getCopy(chat);
  return v && v.job === job && v.phase === 'failed' && v.failure ? v.failure : null;
}

/** Turn on sync for the chat's project here and start copying it. On success the strip shows at once (the first event follows). */
export async function startCopy(chat: string | undefined, facts: { name: string; holderName: string | null; needBytes: number } | null, existing?: 'combine' | 'apart', moving?: boolean): Promise<MeshFetchStartResult> {
  const b = mesh();
  if (!b?.fetchProject) return failed('off');
  if (chat && facts) rememberCopyMeta(chat, { name: facts.name, holderName: facts.holderName });
  let r: MeshFetchStartResult;
  // WHY a bounded wait (live run 9): a start that never answers must end as the general error, never as a card that closes and a person who waits for nothing
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const asked = b.fetchProject({ chatId: chat ?? '', ...(existing ? { existing } : {}), ...(moving ? { moving: true as const } : {}) });
  // WHY a late success is cancelled (review): after the timeout the person sees the error and may press Try again; a job the engine starts LATE would be a copy no card owns. The engine itself refuses a second start for the same chat as 'busy' (fetcher.ts start), so cancelling the late one is what lets Try again work, and its late events are ignored.
  const giveUp = (late: MeshFetchStartResult): void => { if (late.ok && chat) { abandonCopy(chat, late.job); void Promise.resolve(b.cancelFetchProject?.({ job: late.job })).catch((cause) => console.warn('[project-copy] could not stop a copy that started after the wait ended', cause)); } };
  try { r = await Promise.race([asked, new Promise<MeshFetchStartResult>((res) => { timer = setTimeout(() => { timedOut = true; res(failed('error')); }, START_ANSWER_MS); })]); } catch { return failed('error'); } finally { if (timer) clearTimeout(timer); if (timedOut) asked.then(giveUp, (cause) => console.warn('[project-copy] the start answered with an error after the wait ended', cause)); }
  if (r.ok && chat) beginCopy(chat, r.job, 0)  // WHY 0: no total is known until the other device has the project ready; the estimate is never shown as a total (U3);
  return r;
}

/** The window event App listens for: show the tab of this chat (adopting it when the window never heard of it). */
export const SHOW_CHAT_EVENT = 'youcoded:show-chat';
/**
 * Make sure the chat the engine just started is a tab on screen (D1). WHY: the Resume list's copy flow ran with NO tab open; the engine started the chat, but the window stayed on "No active session" and the chat's row left the list (it is "open"), so
 * the person saw nothing at all. The window is asked to show the tab of that chat whether or not it heard the engine's announcement, so the flow is the same with zero, one or many tabs. Where no tab of the chat exists at all, that is said, never left silent.
 */
export async function showChatHere(chat: string, wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): Promise<boolean> {
  const id = chat.slice(chat.indexOf(':') + 1);
  for (let i = 0; i < 20; i++) {
    let list: Array<{ id: string; provider?: string; resumeSessionId?: string; chatId?: string; status?: string }> = [];
    try { list = ((await window.claude?.session?.list?.()) ?? []) as typeof list; } catch { /* benign: asked again below */ }
    const t = list.find((x) => x.status !== 'destroyed' && byKind(kindOfChatId(chat), { 'claude-code': tabRunsChat(x, chat), native: x.id === id, antigravity: x.id === id }));
    if (t) { window.dispatchEvent(new CustomEvent(SHOW_CHAT_EVENT, { detail: { info: t } })); return true; }
    await wait(500);
  }
  return false;
}

/** The strip's Try again: ask the engine again; a refusal shows as the strip's own red notice. */
export async function retryCopy(chat: string): Promise<void> {
  const f = await copyFacts({ chatId: chat });
  if (!f.ok) { noteCopyEvent({ type: 'failed', job: '', chat, failure: f.failure } as MeshFetchEvent); return; }
  const r = await startCopy(chat, f.facts);
  if (!r.ok) noteCopyEvent({ type: 'failed', job: '', chat, failure: r.failure } as MeshFetchEvent);
}
