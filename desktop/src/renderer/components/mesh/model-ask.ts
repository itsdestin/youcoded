// "Continue here" for a chat whose model this device lacks: the app's model chooser is opened and the same call is made again with the pick, instead of a refusal.
// One chooser for every screen that can ask (ContinueAsk.tsx draws it), so no screen words this refusal by itself.
import type { MeshContinueResult } from '../../../shared/mesh-devices-types';
import type { ModelBinding } from '../../../shared/provider-types';

export type ModelPick = { binding: ModelBinding } | { model: string };
type Answer = (pick: ModelPick | null) => void;
let show: ((answer: Answer | null, claude?: boolean) => void) | null = null;
export function setModelChooser(fn: typeof show): void { show = fn; }

type Request = Parameters<NonNullable<NonNullable<Window['claude']['mesh']>['continueHere']>>[0];

/** A call that may be refused for the chat's model: the chooser opens and the call is made again with the pick. Closing it answers `cancelled`: nothing happened and nothing is said. */
async function askingForModel(chatId: string | undefined, call: (pick?: ModelPick) => Promise<MeshContinueResult>): Promise<MeshContinueResult> {
  const r = await call();
  if (!r || r.ok || r.failure.reason !== 'model-missing' || !show) return r;
  const claude = r.failure.detail === 'claude-code';
  // (a Claude Code chat refused for its model in any other way has nothing to choose from here)
  if (!claude && chatId?.startsWith('claude-code:')) return r;
  const open = show;
  const pick = await new Promise<ModelPick | null>((resolve) => open((p) => { open(null); resolve(p); }, claude));
  return pick ? call(pick) : { ok: false, failure: { reason: 'cancelled' } };
}

export function continueHereAsking(req: Request): Promise<MeshContinueResult> {
  return askingForModel(req.chatId, (pick) => window.claude.mesh!.continueHere({ ...req, ...pick }));
}

/** "Resume conversation" on another version of a chat. */
export function resumeVersionAsking(chatId: string, version: string): Promise<MeshContinueResult> {
  return askingForModel(chatId, (pick) => (pick ? window.claude.mesh!.resumeSecondVersion!(chatId, version, pick) : window.claude.mesh!.resumeSecondVersion!(chatId, version)));
}
