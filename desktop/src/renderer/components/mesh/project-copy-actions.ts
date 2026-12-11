// project-copy-actions.ts — starting a copy, and starting it again. No screen here: the popup, the strip's Try again and the tests all call these.
import type { MeshFetchEvent, MeshFetchFactsResult, MeshFetchFailure, MeshFetchStartResult } from '../../../shared/mesh-devices-types';
import { beginCopy, noteCopyEvent, rememberCopyMeta } from '../../state/project-copy';

const mesh = () => (typeof window === 'undefined' ? undefined : window.claude?.mesh);
const failed = (reason: MeshFetchFailure['reason']): { ok: false; failure: MeshFetchFailure } => ({ ok: false, failure: { reason } });

/** What a copy would do (the confirmation's facts), for a chat or for the version a watch strip shows. A thrown call is the engine's plain `error`: no cause is known, so none is named. */
export async function copyFacts(target: { chatId?: string; version?: string }): Promise<MeshFetchFactsResult> {
  const b = mesh();
  if (!b?.fetchProjectFacts) return failed('off');
  try { return await b.fetchProjectFacts(target); } catch { return failed('error'); }
}

/** Turn on sync for the chat's project here and start copying it. On success the strip shows at once (the first event follows). */
export async function startCopy(chat: string | undefined, facts: { name: string; holderName: string | null; needBytes: number } | null): Promise<MeshFetchStartResult> {
  const b = mesh();
  if (!b?.fetchProject) return failed('off');
  if (chat && facts) rememberCopyMeta(chat, { name: facts.name, holderName: facts.holderName });
  let r: MeshFetchStartResult;
  try { r = await b.fetchProject({ chatId: chat ?? '' }); } catch { return failed('error'); }
  if (r.ok && chat) beginCopy(chat, r.job, 0)  // WHY 0: no total is known until the other device has the project ready; the estimate is never shown as a total (U3);
  return r;
}

/** The strip's Try again: ask the engine again; a refusal shows as the strip's own red notice. */
export async function retryCopy(chat: string): Promise<void> {
  const f = await copyFacts({ chatId: chat });
  if (!f.ok) { noteCopyEvent({ type: 'failed', job: '', chat, failure: f.failure } as MeshFetchEvent); return; }
  const r = await startCopy(chat, f.facts);
  if (!r.ok) noteCopyEvent({ type: 'failed', job: '', chat, failure: r.failure } as MeshFetchEvent);
}
